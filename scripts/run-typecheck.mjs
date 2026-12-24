#!/usr/bin/env node

import { spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import { join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(import.meta.dirname, "..");

// Workspaces whose own tsconfig is not part of the root gate.
const PACKAGES_WITHOUT_ROOT_PROJECT = new Set([
  "@yep-anywhere/android",
  "@yep-anywhere/browser-extension",
]);

// Longest first, measured 2026-12-24 (28 s down to 8 s): starting one of these
// last would leave it running alone. Anything unlisted runs afterwards.
export const SLOWEST_PROJECTS = [
  "packages/client/tsconfig.e2e.json",
  "packages/client/tsconfig.json",
  "packages/server/tsconfig.test.json",
  "packages/server/tsconfig.tool-display-tests.json",
  "scripts/tsconfig.ci.json",
  "packages/server/tsconfig.agent-api-eval.json",
  "packages/server/tsconfig.json",
];

// The largest projects peak near 3 GiB of resident memory each.
const BYTES_PER_COMPILER = 3.5 * 1024 ** 3;

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

/**
 * Split a `tsc ... && tsc ...` package script into argument lists. Anything
 * else is an error: skipping it would silently drop a check from the gate.
 */
export function parseTscScript(name, script) {
  return script.split("&&").map((part) => {
    const [command, ...args] = part.trim().split(/\s+/);
    if (command !== "tsc" || /["'|;<>$`]/.test(part)) {
      throw new Error(
        `${name}: expected only plain "tsc" commands joined by "&&", got: ${part.trim()}`,
      );
    }
    return args;
  });
}

function compilerProject(root, directory, args) {
  const projectFlag = args.findIndex(
    (arg) => arg === "-p" || arg === "--project",
  );
  const config = projectFlag === -1 ? "tsconfig.json" : args[projectFlag + 1];
  const workspace = relative(root, directory).replaceAll("\\", "/");
  return { label: posix.join(workspace, config), cwd: directory, args };
}

/**
 * The compiler projects behind `pnpm typecheck`. They come from the same
 * package scripts that run each part on its own, so the two cannot drift.
 */
export function collectProjects(root = ROOT) {
  const projects = [];
  const packagesDirectory = join(root, "packages");
  for (const name of readdirSync(packagesDirectory).sort()) {
    const directory = join(packagesDirectory, name);
    const manifestPath = join(directory, "package.json");
    if (!existsSync(manifestPath)) continue;
    const manifest = readJson(manifestPath);
    if (!PACKAGES_WITHOUT_ROOT_PROJECT.has(manifest.name)) {
      projects.push(compilerProject(root, directory, ["--noEmit"]));
    }
    const testScript = manifest.scripts?.["typecheck:test"];
    if (testScript) {
      for (const args of parseTscScript(
        `${manifest.name} typecheck:test`,
        testScript,
      )) {
        projects.push(compilerProject(root, directory, args));
      }
    }
  }
  const { scripts } = readJson(join(root, "package.json"));
  for (const name of ["tools:typecheck", "e2e:typecheck"]) {
    for (const args of parseTscScript(name, scripts[name])) {
      projects.push(compilerProject(root, root, args));
    }
  }

  const rank = ({ label }) => {
    const index = SLOWEST_PROJECTS.indexOf(label);
    return index === -1 ? SLOWEST_PROJECTS.length : index;
  };
  return projects.sort((a, b) => rank(a) - rank(b));
}

export function resolveConcurrency(
  configured = process.env.YEP_TYPECHECK_CONCURRENCY,
  cpus = os.availableParallelism?.() ?? 4,
  memory = os.totalmem(),
) {
  if (configured) {
    if (!/^[1-9]\d*$/.test(configured)) {
      throw new Error(
        `YEP_TYPECHECK_CONCURRENCY must be a positive integer, got: ${configured}`,
      );
    }
    return Number(configured);
  }
  return Math.max(
    1,
    Math.min(cpus, 6, Math.floor(memory / BYTES_PER_COMPILER)),
  );
}

const running = new Set();

function runTask({ command, args = [], cwd, shell = false }) {
  return new Promise((done) => {
    const child = spawn(command, args, {
      cwd,
      shell,
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => {
        output += chunk;
      });
    }
    child.on("error", (error) => {
      running.delete(child);
      done({ ok: false, output: `Failed to start: ${error.message}` });
    });
    child.on("close", (code, signal) => {
      running.delete(child);
      if (signal) output += `\nTerminated by ${signal}`;
      done({ ok: code === 0, output });
    });
  });
}

/**
 * Run every task, at most `concurrency` at once, and return the labels that
 * failed. Output is held until its task ends so diagnostics never interleave.
 */
export async function runTasks(tasks, concurrency, log = console.log) {
  const queue = [...tasks];
  const failed = [];
  async function worker() {
    for (let task = queue.shift(); task; task = queue.shift()) {
      const start = performance.now();
      const { ok, output } = await runTask(task);
      const seconds = ((performance.now() - start) / 1000).toFixed(1);
      log(`[typecheck] ${ok ? "ok  " : "FAIL"} ${task.label} (${seconds}s)`);
      if (!ok) {
        failed.push(task.label);
        log(output.trim() || "(no output)");
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, tasks.length) }, worker),
  );
  return failed;
}

async function main() {
  const start = performance.now();
  let concurrency;
  try {
    concurrency = resolveConcurrency();
  } catch (error) {
    console.error(`[typecheck] ${error.message}`);
    process.exitCode = 1;
    return;
  }
  const projects = collectProjects();

  // Most projects resolve @yep-anywhere/shared through its emitted
  // declarations, so nothing else may start until that build has finished.
  let failed = await runTasks(
    [
      {
        label: "@yep-anywhere/shared build",
        // One string, because Windows needs a shell to run the pnpm shim.
        command: "pnpm --filter shared build",
        shell: true,
        cwd: ROOT,
      },
      {
        label: "test file coverage",
        command: process.execPath,
        args: ["scripts/check-test-typecheck-coverage.mjs"],
        cwd: ROOT,
      },
    ],
    Math.min(concurrency, 2),
  );

  if (failed.length === 0) {
    const pretty = process.stdout.isTTY ? ["--pretty"] : [];
    failed = await runTasks(
      projects.map(({ label, cwd, args }) => ({
        label,
        cwd,
        command: process.execPath,
        args: [
          // Each workspace may pin its own compiler version.
          createRequire(join(cwd, "package.json")).resolve(
            "typescript/bin/tsc",
          ),
          ...args,
          ...pretty,
        ],
      })),
      concurrency,
    );
  }

  const seconds = ((performance.now() - start) / 1000).toFixed(1);
  if (failed.length > 0) {
    console.error(
      `[typecheck] ${failed.length} failed in ${seconds}s:\n${failed.map((label) => `  ${label}`).join("\n")}`,
    );
    process.exitCode = 1;
    return;
  }
  console.log(
    `[typecheck] ${projects.length} projects passed in ${seconds}s (concurrency ${concurrency})`,
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  for (const [signal, exitCode] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ]) {
    process.once(signal, () => {
      for (const child of running) child.kill();
      process.exit(exitCode);
    });
  }
  await main();
}
