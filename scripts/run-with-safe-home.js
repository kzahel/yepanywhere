#!/usr/bin/env node

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { clearGitRepositoryEnv } from "./lib/git-repository-env.mjs";
import { exitIfUnsafeHome } from "./safe-home.js";

const rawArgs = process.argv.slice(2);
let stdinNull = false;
let temporaryHomeRequested = false;
while (rawArgs[0]?.startsWith("--")) {
  const option = rawArgs.shift();
  if (option === "--stdin-null") {
    stdinNull = true;
    continue;
  }
  if (option === "--temporary-home") {
    temporaryHomeRequested = true;
    continue;
  }
  console.error(`Unknown run-with-safe-home option: ${option}`);
  process.exit(1);
}
const [command, ...args] = rawArgs;

if (!command) {
  console.error(
    "Usage: node scripts/run-with-safe-home.js [--stdin-null] [--temporary-home] <command> [args...]",
  );
  process.exit(1);
}

exitIfUnsafeHome({ entrypoint: command });

// The child finds its repository from its working directory. Inherited routing,
// such as a hook's GIT_DIR, would send test fixtures into the real repository.
clearGitRepositoryEnv(process.env);

// Launch the workspace's Node tools directly instead of their Windows .cmd
// shims. A shell concatenates arguments, loses literal quoting, and emits
// DEP0190 on supported Node versions.
let executable = command;
let childArgs = args;
if (command === "vitest" || command === "tsx") {
  const require = createRequire(join(process.cwd(), "package.json"));
  const packagePath = require.resolve(`${command}/package.json`);
  const metadata = JSON.parse(readFileSync(packagePath, "utf8"));
  const bin =
    typeof metadata.bin === "string" ? metadata.bin : metadata.bin[command];
  executable = process.execPath;
  childArgs = [resolve(dirname(packagePath), bin), ...args];
}

// Tests bind Unix sockets under the child's TMPDIR, and macOS caps socket
// paths at 104 bytes. Its per-user tmpdir (/var/folders/.../T/) leaves too
// little room once nested, so POSIX roots start at /tmp when it is writable.
function createTemporaryRoot() {
  const prefix = "yep-anywhere-test-";
  if (process.platform !== "win32") {
    try {
      return mkdtempSync(join("/tmp", prefix));
    } catch {
      // Fall back to the platform tmpdir, e.g. in sandboxes without /tmp.
    }
  }
  return mkdtempSync(join(tmpdir(), prefix));
}

const temporaryRoot = temporaryHomeRequested
  ? createTemporaryRoot()
  : undefined;
const temporaryHome = temporaryRoot ? join(temporaryRoot, "home") : undefined;
const temporaryDirectory = temporaryRoot
  ? join(temporaryRoot, "tmp")
  : undefined;
if (temporaryHome && temporaryDirectory) {
  mkdirSync(temporaryHome);
  mkdirSync(temporaryDirectory);
}
let cleaned = false;
function cleanupTemporaryHome() {
  if (!temporaryRoot || cleaned) return;
  cleaned = true;
  rmSync(temporaryRoot, { recursive: true, maxRetries: 3, retryDelay: 100 });
}

// Other package-script commands may still be .cmd shims on Windows. Native
// Node and the tools resolved above do not need that fallback.
const isWindows = process.platform === "win32";

const child = spawn(executable, childArgs, {
  stdio: [stdinNull ? "ignore" : "inherit", "inherit", "inherit"],
  env: temporaryHome
    ? {
        ...process.env,
        HOME: temporaryHome,
        USERPROFILE: temporaryHome,
        TMPDIR: temporaryDirectory,
        TEMP: temporaryDirectory,
        TMP: temporaryDirectory,
      }
    : process.env,
  ...(isWindows && executable !== process.execPath && command !== "node"
    ? { shell: true }
    : {}),
});

child.on("exit", (code, signal) => {
  cleanupTemporaryHome();
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }

  process.exit(code ?? 1);
});

child.on("error", (error) => {
  cleanupTemporaryHome();
  console.error(`Failed to start ${command}: ${error.message}`);
  process.exit(1);
});
