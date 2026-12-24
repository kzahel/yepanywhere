#!/usr/bin/env node
/**
 * Assign client E2E spec files to CI shards by measured time.
 *
 * Playwright's `--shard` cuts the ordered file list into contiguous runs of
 * equal case counts, and `PWTEST_SHARD_WEIGHTS` still counts cases. Our cases
 * range from 0.1s to 40s, so equal counts left one shard with more than twice
 * the other's work. This plans shards from per-file seconds instead and writes
 * a Playwright `--test-list` file for one shard.
 *
 *   (no command)
 *       Report the suite's planned time against its budget and name the spec
 *       files that have no recorded duration.
 *   plan --shard <i>/<n> --out <file>
 *       Longest-processing-time-first assignment of every spec file the
 *       default Playwright configuration runs. A file absent from the durations
 *       record gets the record's median, so a new spec still runs in exactly
 *       one shard.
 *   record --run <ci-run-id> | record <report.json>...
 *       Replace the durations record from Playwright JSON reports, one per
 *       shard of the same run; `--run` downloads a CI run's reports with gh.
 *       A file's time is the sum of its cases' final attempts, which includes
 *       its hooks and first-use worker fixtures.
 *
 * The plan depends only on the checked-out tree and the record, so every shard
 * of one CI run computes the same partition. Stale durations cost balance, not
 * coverage.
 *
 * The record's `budgetSeconds` caps the suite's total planned case time.
 * Planning fails above it, so growth past the budget is a decision made in
 * the change that crosses it: trim or move cases to a cheaper level, or raise
 * the budget (and usually the shard count) with the reason in the commit.
 */

import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { specsOutsideDefaultSuite } from "../packages/client/e2e/specs-outside-default-suite.mjs";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const testDir = join(repoRoot, "packages", "client", "e2e");
const recordPath = join(testDir, "shard-durations.json");
// Playwright's default testMatch.
const specPattern = /\.(spec|test)\.(c|m)?[jt]sx?$/;

function usage(message) {
  if (message) console.error(message);
  console.error(
    "usage: e2e-shard-plan.mjs\n" +
      "       e2e-shard-plan.mjs plan --shard <i>/<n> --out <file>\n" +
      "       e2e-shard-plan.mjs record --run <ci-run-id> | <report.json>...",
  );
  process.exit(2);
}

/** Spec files the default Playwright configuration runs. */
export function listSpecFiles(dir = testDir) {
  const files = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...listSpecFiles(path));
    else if (
      specPattern.test(entry.name) &&
      !specsOutsideDefaultSuite.includes(entry.name)
    )
      files.push(relative(testDir, path).split(sep).join("/"));
  }
  return files.sort();
}

function readRecord() {
  try {
    const record = JSON.parse(readFileSync(recordPath, "utf8"));
    return {
      budgetSeconds: record.budgetSeconds,
      seconds: record.seconds ?? {},
    };
  } catch (error) {
    if (error.code === "ENOENT") return { seconds: {} };
    throw error;
  }
}

/** A GitHub annotation in Actions, plain text elsewhere. */
function annotate(level, message) {
  if (process.env.GITHUB_ACTIONS === "true")
    console.log(`::${level}::${message}`);
  else console.log(`${level}: ${message}`);
}

export function planShards(files, seconds, total) {
  const known = Object.values(seconds).sort((a, b) => a - b);
  const fallback = known.length ? known[Math.floor(known.length / 2)] : 1;
  const weighted = files.map((file) => ({
    file,
    weight: seconds[file] ?? fallback,
  }));
  // Heaviest first; the file name breaks ties so every shard agrees.
  weighted.sort((a, b) => b.weight - a.weight || a.file.localeCompare(b.file));
  const shards = Array.from({ length: total }, () => ({ load: 0, files: [] }));
  for (const item of weighted) {
    let target = shards[0];
    for (const shard of shards) if (shard.load < target.load) target = shard;
    target.load += item.weight;
    target.files.push(item.file);
  }
  return shards;
}

function reportOverBudget(planned, budgetSeconds) {
  if (budgetSeconds === undefined || planned <= budgetSeconds) return;
  annotate(
    "error",
    `E2E planned case time ${Math.round(planned)}s exceeds budgetSeconds ${budgetSeconds} in packages/client/e2e/shard-durations.json. Trim or move cases to a cheaper level, or raise the budget deliberately (topics/e2e-testing.md#suite-time-budget).`,
  );
  process.exit(1);
}

function summarize() {
  const files = listSpecFiles();
  const { budgetSeconds, seconds } = readRecord();
  const [suite] = planShards(files, seconds, 1);
  const unrecorded = files.filter((file) => seconds[file] === undefined);
  console.log(
    `E2E suite: ${files.length} spec files, ${unrecorded.length} without a recorded duration; planned ${Math.round(suite.load)}s of ${budgetSeconds ?? "unbudgeted"}s`,
  );
  for (const file of unrecorded) console.log(`  unrecorded: ${file}`);
  reportOverBudget(suite.load, budgetSeconds);
}

function plan(args) {
  let shardArg;
  let out;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--shard") shardArg = args[++i];
    else if (args[i] === "--out") out = args[++i];
    else usage(`unknown argument: ${args[i]}`);
  }
  const match = /^(\d+)\/(\d+)$/.exec(shardArg ?? "");
  if (!match || !out) usage("plan needs --shard <i>/<n> and --out <file>");
  const current = Number(match[1]);
  const total = Number(match[2]);
  if (current < 1 || current > total) usage(`invalid shard ${shardArg}`);

  const files = listSpecFiles();
  const { budgetSeconds, seconds } = readRecord();
  const shards = planShards(files, seconds, total);
  const mine = shards[current - 1];
  writeFileSync(out, `${mine.files.sort().join("\n")}\n`);
  const loads = shards.map((s) => `${Math.round(s.load)}s`).join(" / ");
  console.log(
    `E2E shard ${current}/${total}: ${mine.files.length} of ${files.length} files; planned loads ${loads}`,
  );
  const unrecorded = files.filter((file) => seconds[file] === undefined);
  // Every shard computes the same totals; annotate once per run.
  if (current === 1 && unrecorded.length >= 10)
    annotate(
      "notice",
      `${unrecorded.length} E2E spec files have no recorded duration; refresh with \`node scripts/e2e-shard-plan.mjs record --run <green run id>\`.`,
    );
  const planned = shards.reduce((sum, shard) => sum + shard.load, 0);
  reportOverBudget(planned, budgetSeconds);
}

function downloadRunReports(runId) {
  const dir = mkdtempSync(join(tmpdir(), "e2e-shard-reports-"));
  execFileSync(
    "gh",
    ["run", "download", runId, "--pattern", "e2e-report-shard-*", "--dir", dir],
    { stdio: "inherit" },
  );
  const reports = [];
  const collect = (path) => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const child = join(path, entry.name);
      if (entry.isDirectory()) collect(child);
      else if (entry.name.endsWith(".json")) reports.push(child);
    }
  };
  collect(dir);
  return { dir, reports };
}

function record(args) {
  let download;
  let reports = args;
  if (args[0] === "--run") {
    if (!args[1]) usage("record --run needs a CI run id");
    download = downloadRunReports(args[1]);
    reports = download.reports;
  }
  if (!reports.length)
    usage("record needs at least one Playwright JSON report");
  const seconds = {};
  const visit = (suite, file) => {
    const owner = suite.file ?? file;
    for (const spec of suite.specs ?? []) {
      for (const test of spec.tests) {
        const final = test.results.at(-1);
        if (!final) continue;
        seconds[owner] = (seconds[owner] ?? 0) + final.duration / 1000;
      }
    }
    for (const child of suite.suites ?? []) visit(child, owner);
  };
  for (const path of reports) {
    for (const suite of JSON.parse(readFileSync(path, "utf8")).suites)
      visit(suite);
  }
  const sorted = Object.fromEntries(
    Object.entries(seconds)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([file, value]) => [file, Math.round(value * 10) / 10]),
  );
  const { budgetSeconds } = readRecord();
  writeFileSync(
    recordPath,
    `${JSON.stringify({ budgetSeconds, seconds: sorted }, null, 2)}\n`,
  );
  if (download) rmSync(download.dir, { recursive: true, force: true });
  const total = Object.values(sorted).reduce((sum, value) => sum + value, 0);
  console.log(
    `Recorded ${Object.keys(sorted).length} spec files, ${Math.round(total)}s of ${budgetSeconds ?? "unbudgeted"}s`,
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === undefined) summarize();
  else if (command === "plan") plan(rest);
  else if (command === "record") record(rest);
  else usage();
}
