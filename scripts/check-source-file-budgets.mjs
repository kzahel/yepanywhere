#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

const THRESHOLD_LINES = 1500;
// A file over the threshold may grow only to the next multiple of this above
// its length at the base revision. Growth within a step never moves the limit,
// so limits need no committed record and only ever fall.
const STEP_LINES = 100;
// `:(glob)` keeps `*` from crossing `/`, so only direct package source roots
// (`packages/<name>/src/**`) are in scope, not nested trees such as
// `packages/android/app/src` or a vendored `.../library/src`.
const SOURCE_PATHSPEC = ":(glob)packages/*/src/**";
const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXCLUDED_SOURCE =
  /(?:\/__tests__\/|\/test\/|\/tests\/|\/generated\/|\.test\.|\.spec\.|\.test-support\.|\.d\.ts$)/;
// The reason is required, so an exception explains itself where it applies.
const EXCEPTION = /^\/\/ source-size-limit: (\d+) (\S.{19,})$/m;

function usage() {
  console.log(`Usage: node scripts/check-source-file-budgets.mjs [options]

Options:
  --list         Print every file over ${THRESHOLD_LINES} lines with its count and limit.
  --base <rev>   Measure growth from <rev>. CI passes the pull request base or
                 the pre-push commit. Also read from SOURCE_BUDGET_BASE.
                 Defaults to where HEAD left origin/main, else HEAD. An
                 unavailable base fails the check.
  -h, --help     Show help.

A production source file may not exceed ${THRESHOLD_LINES} lines, or, if it already did at
the base, the next multiple of ${STEP_LINES} above its length there. A
maintainer-approved exception is a line comment in the file:

  // source-size-limit: 1700 <why no extraction could offset this>

Read topics/typescript-module-boundary-refactor.md#growth-guard before adding one.
`);
}

function parseArgs(argv) {
  const options = { list: false, base: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      usage();
      process.exit(0);
    }
    if (arg === "--list") {
      options.list = true;
      continue;
    }
    if (arg === "--base" && index + 1 < argv.length) {
      options.base = argv[++index];
      continue;
    }
    console.error(`Unknown argument: ${arg}`);
    usage();
    process.exit(2);
  }
  const envBase = process.env.SOURCE_BUDGET_BASE?.trim();
  if (options.base === undefined && envBase && !/^0+$/.test(envBase)) {
    options.base = envBase;
  }
  return options;
}

function git(args) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitSucceeds(args) {
  try {
    git(args);
    return true;
  } catch {
    return false;
  }
}

function listProductionSources() {
  // Tracked plus untracked-but-not-ignored, so a new file fails before commit.
  const output = git([
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    SOURCE_PATHSPEC,
  ]);
  return [...new Set(output.split("\0"))]
    .filter((file) => SOURCE_EXTENSION.test(file))
    .filter((file) => !EXCLUDED_SOURCE.test(`/${file}`))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

function lineCount(text) {
  if (text.length === 0) return 0;
  const newlines = text.match(/\n/g)?.length ?? 0;
  return newlines + (text.endsWith("\n") ? 0 : 1);
}

async function readSource(file) {
  try {
    return await readFile(path.join(repoRoot, file), "utf8");
  } catch (error) {
    // A deleted-but-still-indexed file is not a source file any more.
    if (error?.code === "ENOENT") return undefined;
    throw error;
  }
}

function resolveBase(baseOption) {
  if (baseOption !== undefined) {
    if (
      !gitSucceeds([
        "rev-parse",
        "--verify",
        "--quiet",
        `${baseOption}^{commit}`,
      ])
    ) {
      throw new Error(
        `base revision ${baseOption} is not available; fetch it before running the check`,
      );
    }
    return baseOption;
  }
  // Unpublished commits count as growth, so several cannot each add a step.
  return gitSucceeds(["merge-base", "HEAD", "origin/main"])
    ? git(["merge-base", "HEAD", "origin/main"]).trim()
    : "HEAD";
}

/** Line counts of these files at `rev`; a file absent there has none. */
function countsAt(rev, files) {
  const counts = new Map();
  for (const file of files) {
    if (gitSucceeds(["cat-file", "-e", `${rev}:${file}`]))
      counts.set(file, lineCount(git(["show", `${rev}:${file}`])));
  }
  return counts;
}

const options = parseArgs(process.argv.slice(2));
let base;
try {
  base = resolveBase(options.base);
} catch (error) {
  console.error(`source-file-budgets: ${error.message}`);
  process.exit(1);
}

const sources = listProductionSources();
const oversized = [];
for (const file of sources) {
  const text = await readSource(file);
  if (text === undefined) continue;
  const count = lineCount(text);
  if (count > THRESHOLD_LINES) {
    oversized.push({
      file,
      count,
      exception: Number(EXCEPTION.exec(text)?.[1] ?? 0),
    });
  }
}
const baseCounts = countsAt(
  base,
  oversized.map(({ file }) => file),
);
const rows = oversized
  .map(({ file, count, exception }) => ({
    file,
    count,
    limit: Math.max(
      THRESHOLD_LINES,
      Math.ceil((baseCounts.get(file) ?? 0) / STEP_LINES) * STEP_LINES,
      exception,
    ),
  }))
  .sort((a, b) => b.count - a.count);

console.log(
  `Source file sizes: ${sources.length} production source files, ${rows.length} over ${THRESHOLD_LINES} lines (growth measured from ${base}).`,
);
if (options.list) {
  for (const { file, count, limit } of rows) {
    console.log(`  ${count}/${limit}  ${file}`);
  }
}

const over = rows.filter(({ count, limit }) => count > limit);
if (over.length > 0) {
  for (const { file, count, limit } of over) {
    console.error(
      `source-file-budgets: ${file}: ${count} lines exceeds its limit of ${limit} (+${count - limit})`,
    );
  }
  console.error(
    "Put new behavior in a domain-named module and keep only wiring in the large file, or extract existing code to offset growth. An exception needs maintainer approval; see --help.",
  );
  process.exit(1);
}
