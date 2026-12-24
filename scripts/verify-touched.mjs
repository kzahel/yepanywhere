#!/usr/bin/env node

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { clearGitRepositoryEnv } from "./lib/git-repository-env.mjs";

const ROOT = resolve(import.meta.dirname, "..");

const ZERO_SHA = /^0+$/;
const CODE_EXTENSIONS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|css|json)$/i;
const BIOME_EXTENSIONS = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs|json|jsonc)$/i;
const TYPECHECK_ROOTS = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
  "vitest.config.ts",
]);

function normalizePath(filePath) {
  return filePath.replaceAll("\\", "/").replace(/^\.\//, "");
}

function runGit(args) {
  return execFileSync("git", args, {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function tryRunGit(args) {
  try {
    return runGit(args);
  } catch {
    return null;
  }
}

export function classifyTouchedFiles(
  rawFiles,
  options = { typecheckOnly: false, includeNativeProviders: false },
) {
  const files = [...new Set(rawFiles.map(normalizePath).filter(Boolean))];
  const biomeFiles = [];
  const e2eSpecs = [];
  let needsTypecheck = false;
  let needsSiteBuild = false;
  const packages = new Set();
  let nativeProviderTestsTouched = false;

  for (const file of files) {
    if (BIOME_EXTENSIONS.test(file) && !file.startsWith("site/")) {
      biomeFiles.push(file);
    }

    if (file.startsWith("site/")) {
      if (!file.endsWith(".md") || file.startsWith("site/src/")) {
        needsSiteBuild = true;
      }
      continue;
    }

    if (file.startsWith("packages/client/e2e/")) {
      if (/\.(spec|test)\.ts$/.test(file)) {
        e2eSpecs.push(file);
      }
      if (CODE_EXTENSIONS.test(file)) {
        needsTypecheck = true;
      }
      continue;
    }

    if (file.startsWith("packages/server/test/native-provider/")) {
      nativeProviderTestsTouched = true;
    }

    if (CODE_EXTENSIONS.test(file) || TYPECHECK_ROOTS.has(file)) {
      if (
        file.startsWith("packages/") ||
        file.startsWith("scripts/") ||
        TYPECHECK_ROOTS.has(file)
      ) {
        needsTypecheck = true;
      }
    }

    const pkgMatch = /^packages\/([^/]+)\//.exec(file);
    if (pkgMatch && CODE_EXTENSIONS.test(file)) {
      const pkg = pkgMatch[1];
      if (
        pkg === "shared" ||
        pkg === "client" ||
        pkg === "server" ||
        pkg === "relay" ||
        pkg === "push-broker"
      ) {
        packages.add(pkg);
      }
    }
  }

  // Changes in shared affect both client and server contracts.
  if (packages.has("shared")) {
    packages.add("client");
    packages.add("server");
  }

  const commands = [];
  if (biomeFiles.length > 0) {
    commands.push({
      label: `Biome lint + format (${biomeFiles.length} touched file${biomeFiles.length === 1 ? "" : "s"})`,
      command: process.execPath,
      args: [
        "scripts/biome.cjs",
        "check",
        "--assist-enabled=false",
        "--no-errors-on-unmatched",
        ...biomeFiles,
      ],
      filterExistingFromIndex: 4,
    });
  }

  if (needsTypecheck) {
    commands.push({
      label: "Workspace typecheck",
      command: "pnpm",
      args: ["typecheck"],
    });
  }

  if (!options.typecheckOnly) {
    const orderedPackages = [
      "shared",
      "client",
      "server",
      "relay",
      "push-broker",
    ];
    for (const pkg of orderedPackages) {
      if (!packages.has(pkg)) continue;
      if (
        pkg === "server" &&
        !options.includeNativeProviders &&
        !nativeProviderTestsTouched
      ) {
        commands.push({
          label: "Server unit tests (excluding native-provider CLI matrix)",
          command: "pnpm",
          args: [
            "--dir",
            "packages/server",
            "test",
            "--exclude",
            "test/native-provider/**",
          ],
        });
      } else {
        commands.push({
          label: `${pkg} unit tests`,
          command: "pnpm",
          args: ["--dir", `packages/${pkg}`, "test"],
        });
      }
    }

    if (needsSiteBuild) {
      commands.push({
        label: "Website build",
        command: "pnpm",
        args: ["site:build"],
      });
    }
  }

  return {
    files,
    biomeFiles,
    e2eSpecs,
    needsTypecheck,
    needsSiteBuild,
    packages: [...packages],
    commands,
  };
}

export function collectPrePushRanges(stdinText) {
  const ranges = [];
  for (const rawLine of stdinText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [, localSha, , remoteSha] = line.split(/\s+/);
    if (!localSha || ZERO_SHA.test(localSha)) continue;
    if (remoteSha && !ZERO_SHA.test(remoteSha)) {
      ranges.push(`${remoteSha}..${localSha}`);
    } else {
      const mergeBase = tryRunGit(["merge-base", "origin/main", localSha]);
      if (mergeBase && mergeBase !== localSha) {
        ranges.push(`${mergeBase}..${localSha}`);
      } else {
        ranges.push(`${localSha}~1..${localSha}`);
      }
    }
  }
  return ranges;
}

function collectDefaultTouchedFiles() {
  const files = new Set();
  const base =
    tryRunGit(["merge-base", "origin/main", "HEAD"]) ??
    tryRunGit(["rev-parse", "HEAD~1"]);
  if (base) {
    const committed = tryRunGit(["diff", "--name-only", `${base}..HEAD`]);
    for (const line of (committed ?? "").split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }
  for (const diffArgs of [
    ["diff", "--name-only"],
    ["diff", "--name-only", "--cached"],
  ]) {
    const out = tryRunGit(diffArgs);
    for (const line of (out ?? "").split(/\r?\n/)) {
      if (line.trim()) files.add(line.trim());
    }
  }
  return [...files];
}

function hasDirtyTrackedCodeFiles() {
  const status = tryRunGit(["status", "--porcelain", "--untracked-files=no"]);
  if (!status) return false;
  return status.split(/\r?\n/).some((line) => {
    const file = line.slice(3).trim();
    return Boolean(file) && CODE_EXTENSIONS.test(file);
  });
}

function runStep(step) {
  let args = step.args;
  if (typeof step.filterExistingFromIndex === "number") {
    const prefix = args.slice(0, step.filterExistingFromIndex);
    const existing = args
      .slice(step.filterExistingFromIndex)
      .filter((file) => existsSync(resolve(ROOT, file)));
    if (existing.length === 0) return;
    args = [...prefix, ...existing];
  }
  console.log(`\n[verify] ${step.label}`);
  console.log(`[verify] $ ${step.command} ${args.join(" ")}`);
  const result = spawnSync(step.command, args, {
    cwd: ROOT,
    // Only the steps: this script's own Git queries keep the hook's routing.
    env: clearGitRepositoryEnv({ ...process.env }),
    stdio: "inherit",
    shell: process.platform === "win32" && step.command === "pnpm",
  });
  if (result.error) {
    console.error(
      `[verify] Failed to launch ${step.command}: ${result.error.message}`,
    );
    process.exit(1);
  }
  if ((result.status ?? 1) !== 0) {
    process.exit(result.status ?? 1);
  }
}

function parseCliArgs(argv) {
  const options = {
    range: null,
    staged: false,
    prePush: false,
    dryRun: false,
    typecheckOnly: false,
    includeNativeProviders: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--range") {
      options.range = argv[++i] ?? null;
    } else if (arg === "--staged") {
      options.staged = true;
    } else if (arg === "--pre-push") {
      options.prePush = true;
    } else if (arg === "--dry-run") {
      options.dryRun = true;
    } else if (arg === "--typecheck-only" || arg === "--fast") {
      options.typecheckOnly = true;
    } else if (arg === "--include-native-providers" || arg === "--full") {
      options.includeNativeProviders = true;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: node scripts/verify-touched.mjs [--range <revspec>] [--staged] [--pre-push] [--fast|--typecheck-only] [--full] [--dry-run]",
      );
      process.exit(0);
    } else {
      console.error(`Unknown option: ${arg}`);
      process.exit(1);
    }
  }
  return options;
}

function main() {
  const options = parseCliArgs(process.argv.slice(2));
  if (options.prePush) {
    const mode = process.env.YEP_PRE_PUSH_VERIFY;
    if (mode === "0" || mode === "false" || mode === "skip") {
      console.log(
        "[verify] pre-push verification skipped (YEP_PRE_PUSH_VERIFY=0).",
      );
      return;
    }
    if (mode === "typecheck") {
      options.typecheckOnly = true;
    }
  }

  let touchedFiles = [];
  if (options.prePush) {
    const stdinText = readFileSync(0, "utf8");
    const ranges = collectPrePushRanges(stdinText);
    const fileSet = new Set();
    for (const range of ranges) {
      const out = tryRunGit(["diff", "--name-only", range]);
      for (const line of (out ?? "").split(/\r?\n/)) {
        if (line.trim()) fileSet.add(line.trim());
      }
    }
    touchedFiles = [...fileSet];
  } else if (options.range) {
    const out = runGit(["diff", "--name-only", options.range]);
    touchedFiles = out.split(/\r?\n/).filter(Boolean);
  } else if (options.staged) {
    const out = runGit(["diff", "--name-only", "--cached"]);
    touchedFiles = out.split(/\r?\n/).filter(Boolean);
  } else {
    touchedFiles = collectDefaultTouchedFiles();
  }

  const plan = classifyTouchedFiles(touchedFiles, {
    typecheckOnly: options.typecheckOnly,
    includeNativeProviders: options.includeNativeProviders,
  });

  if (plan.commands.length === 0) {
    console.log("[verify] No code/config changes require verification.");
    return;
  }

  if (options.prePush && hasDirtyTrackedCodeFiles()) {
    console.warn(
      "[verify] Working tree has uncommitted code changes; skipping pre-push checks so unrelated edits do not interfere. Run `pnpm verify` on a clean tree (or set YEP_PRE_PUSH_VERIFY=0 to silence).",
    );
    return;
  }

  if (options.dryRun) {
    for (const step of plan.commands) {
      console.log(
        `[dry-run] ${step.label}: ${step.command} ${step.args.join(" ")}`,
      );
    }
    if (plan.e2eSpecs.length > 0) {
      console.log(
        `[dry-run] Touched E2E specs (run separately): pnpm test:e2e ${plan.e2eSpecs.map((f) => f.replace(/^packages\/client\/e2e\//, "")).join(" ")}`,
      );
    }
    return;
  }

  for (const step of plan.commands) {
    runStep(step);
  }

  if (plan.e2eSpecs.length > 0) {
    const specs = plan.e2eSpecs.map((f) =>
      f.replace(/^packages\/client\/e2e\//, ""),
    );
    console.log(
      `\n[verify] Note: touched E2E specs were typechecked; run them with:\n  pnpm test:e2e ${specs.join(" ")}`,
    );
  }
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  main();
}
