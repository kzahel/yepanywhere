import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Checks a quality score of production sources against a committed ceiling.
 *
 * A check scores each file by how far it is over some threshold. The total
 * over all files has a ceiling in scripts/quality-ceilings.json, set with
 * headroom and changed rarely, so ordinary commits never edit it. One file may
 * grow a little in one change, or by any amount when the total does not rise.
 * Contract: topics/typescript-module-boundary-refactor.md#growth-guard
 */
export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

export const CEILINGS_PATH = "scripts/quality-ceilings.json";
// Lowering a ceiling has to record a large improvement and leave room under
// it. A ceiling set at the score just reached would block the next change.
export const MIN_CEILING_DROP = 0.15;
export const MIN_HEADROOM = 0.1;
const MIN_REASON_LENGTH = 20;

// `:(glob)` keeps `*` from crossing `/`, so only direct package source roots
// (`packages/<name>/src/**`) are in scope, not nested trees such as
// `packages/android/app/src` or a vendored `.../library/src`.
const SOURCE_PATHSPEC = ":(glob)packages/*/src/**";
const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXCLUDED_SOURCE =
  /(?:\/__tests__\/|\/test\/|\/tests\/|\/generated\/|\.test\.|\.spec\.|\.test-support\.|\.d\.ts$)/;

export function isProductionSource(file) {
  return SOURCE_EXTENSION.test(file) && !EXCLUDED_SOURCE.test(`/${file}`);
}

function git(args, input) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function tryGit(args) {
  try {
    return git(args).toString("utf8").trim();
  } catch {
    return undefined;
  }
}

/** Production source text by path, skipping files deleted but still indexed. */
export async function readProductionSources() {
  // Tracked plus untracked-but-not-ignored, so a new file fails before commit.
  const files = git([
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "-z",
    "--",
    SOURCE_PATHSPEC,
  ])
    .toString("utf8")
    .split("\0")
    .filter(isProductionSource);
  const sources = new Map();
  for (const file of [...new Set(files)].sort((a, b) => (a < b ? -1 : 1))) {
    try {
      sources.set(file, await readFile(path.join(repoRoot, file), "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return sources;
}

/** Text of these files at a revision, read in one Git process. */
export function readFilesAt(rev, files) {
  const output = git(
    ["cat-file", "--batch"],
    files.map((file) => `${rev}:${file}\n`).join(""),
  );
  const sources = new Map();
  let offset = 0;
  for (const file of files) {
    const headerEnd = output.indexOf("\n", offset);
    const header = output.toString("utf8", offset, headerEnd);
    offset = headerEnd + 1;
    if (header.endsWith(" missing")) continue;
    const size = Number(header.split(" ").at(-1));
    sources.set(file, output.toString("utf8", offset, offset + size));
    offset += size + 1;
  }
  return sources;
}

export function productionSourcesAt(rev) {
  const files = git(["ls-tree", "-r", "-z", "--name-only", rev, "packages"])
    .toString("utf8")
    .split("\0")
    .filter((file) => /^packages\/[^/]+\/src\//.test(file))
    .filter(isProductionSource);
  return readFilesAt(rev, files);
}

/**
 * The commit to measure growth from: the requested one, else where `head` left
 * origin/main, so unpublished commits share one allowance, else `head`.
 */
export function resolveBase(requested, head = "HEAD") {
  if (requested) {
    const base = tryGit([
      "rev-parse",
      "--verify",
      "--quiet",
      `${requested}^{commit}`,
    ]);
    if (!base) {
      throw new Error(
        `base revision ${requested} is not available; fetch it before running the check`,
      );
    }
    return base;
  }
  return tryGit(["merge-base", head, "origin/main"]) ?? head;
}

function sum(scores) {
  return [...scores.values()].reduce((total, score) => total + score, 0);
}

function without(scores, files) {
  return new Map([...scores].filter(([file]) => !files.has(file)));
}

function hasReason(reason, previous) {
  return (
    typeof reason === "string" &&
    reason.trim().length >= MIN_REASON_LENGTH &&
    reason !== previous
  );
}

/** Problems with changing a ceiling from `before` to `after`. */
function checkCeilingChange(before, after, total) {
  if (!before || before.ceiling === after.ceiling) return [];
  if (after.ceiling > before.ceiling) {
    return hasReason(after.reason, before.reason)
      ? []
      : [
          `ceiling raised from ${before.ceiling} to ${after.ceiling}; that needs maintainer approval and a new "reason"`,
        ];
  }
  const highest = Math.floor(before.ceiling * (1 - MIN_CEILING_DROP));
  const room = Math.floor(after.ceiling * (1 - MIN_HEADROOM));
  if (after.ceiling <= highest && total <= room) return [];
  return [
    `ceiling lowered from ${before.ceiling} to ${after.ceiling} at a total of ${total}; lower it only to ${highest} or less, and only once the total is ${room} or less. Leave it alone until then`,
  ];
}

/**
 * Compare per-file scores with the ceiling and with the base revision.
 *
 * @param {object} input
 * @param {string} input.name Key of the check in the ceilings file.
 * @param {number} input.slack Growth one file may have when the total rises.
 * @param {Map<string, number>} input.scores Files with a score over zero.
 * @param {Map<string, number>} input.baseScores The same at the base.
 * @param {Set<string>} input.changed Files that differ from the base.
 * @param {object} input.config The ceilings file.
 * @param {object} [input.baseConfig] The ceilings file at the base, if any.
 */
export function evaluate(input) {
  const { name, slack, scores, baseScores, changed, config, baseConfig } =
    input;
  const target = config.ceilings[name];
  const exemptions = config.exemptions.filter(({ check }) => check === name);
  const exempt = new Set(exemptions.map(({ file }) => file));
  const total = sum(without(scores, exempt));
  const baseTotal = sum(without(baseScores, exempt));
  const errors = checkCeilingChange(baseConfig?.ceilings[name], target, total);

  if (total > target.ceiling) {
    errors.push(`total ${total} is over the ceiling of ${target.ceiling}`);
  }
  if (total > baseTotal) {
    for (const [file, score] of without(scores, exempt)) {
      const growth = score - (baseScores.get(file) ?? 0);
      if (growth > slack) {
        errors.push(
          `${file}: score rose by ${growth} to ${score}; one change may add ${slack} to a file unless the total falls or stays level (it rose by ${total - baseTotal})`,
        );
      }
    }
  }
  for (const { file, reason } of exemptions) {
    const earlier = baseConfig?.exemptions.find(
      (entry) => entry.check === name && entry.file === file,
    );
    if (!hasReason(reason)) {
      errors.push(`${file}: an exemption needs a "reason"`);
    } else if (!scores.has(file)) {
      errors.push(`${file}: no longer over the threshold; drop its exemption`);
    } else if (earlier && changed.has(file) && earlier.reason === reason) {
      errors.push(
        `${file}: this file was exempted for an earlier fix (${reason}). Split it and drop the exemption, or give a new reason if this is another urgent fix`,
      );
    }
  }

  const next = Math.floor(target.ceiling * (1 - MIN_CEILING_DROP));
  const canLower = total <= Math.floor(next * (1 - MIN_HEADROOM));
  return { errors, total, baseTotal, lowerTo: canLower ? next : undefined };
}

function parseArgs(argv, usage) {
  const options = { list: false, base: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      console.log(usage);
      process.exit(0);
    }
    if (arg === "--list") {
      options.list = true;
    } else if (arg === "--base" && index + 1 < argv.length) {
      options.base = argv[++index];
    } else {
      console.error(`Unknown argument: ${arg}`);
      console.log(usage);
      process.exit(2);
    }
  }
  // One base revision serves every quality check in `pnpm lint`.
  const envBase = process.env.SOURCE_BUDGET_BASE?.trim();
  if (options.base === undefined && envBase && !/^0+$/.test(envBase)) {
    options.base = envBase;
  }
  return options;
}

function scoreByFile(sites) {
  const scores = new Map();
  for (const { file, score } of sites) {
    scores.set(file, (scores.get(file) ?? 0) + score);
  }
  return scores;
}

/** Scores at the base: only files that differ from it are measured again. */
function scoreBase(check, base, scores) {
  const changed = new Set(
    git(["diff", "--name-only", "--no-renames", "-z", base, "--", "packages"])
      .toString("utf8")
      .split("\0")
      .filter(isProductionSource),
  );
  const findBaseSites = check.findBaseSites ?? check.findSites;
  const baseSites = findBaseSites(readFilesAt(base, [...changed]));
  // A file that is new and untracked is missing from the diff.
  const unchanged = [...scores.keys()].filter((file) => !changed.has(file));
  const known = readFilesAt(base, unchanged);
  return {
    changed,
    baseScores: new Map([
      ...[...scores].filter(([file]) => known.has(file)),
      ...scoreByFile(baseSites),
    ]),
  };
}

/**
 * Run one check as a command.
 *
 * @param {object} check
 * @param {string} check.name Prefix for its messages and its ceilings key.
 * @param {string} check.unit What the score counts.
 * @param {number} check.slack See `evaluate`.
 * @param {string} check.usage Help text.
 * @param {string} check.advice Printed after any failure.
 * @param {(sources: Map<string, string>) => { file: string, line: number, detail: string, score: number }[]} check.findSites
 * @param {typeof check.findSites} [check.findBaseSites] For text that is not on disk, when `findSites` needs it there.
 * @param {(sources: Map<string, string>) => string[]} [check.findErrors] Failures no ceiling or exemption can accept.
 */
export async function runQualityCheck(check) {
  const { name } = check;
  const options = parseArgs(process.argv.slice(2), check.usage);
  let base;
  try {
    base = resolveBase(options.base);
  } catch (error) {
    console.error(`${name}: ${error.message}`);
    process.exit(1);
  }
  const config = JSON.parse(
    await readFile(path.join(repoRoot, CEILINGS_PATH), "utf8"),
  );
  const baseText = readFilesAt(base, [CEILINGS_PATH]).get(CEILINGS_PATH);
  const sources = await readProductionSources();
  const sites = check.findSites(sources);
  const scores = scoreByFile(sites);
  const { errors, total, baseTotal, lowerTo } = evaluate({
    name,
    slack: check.slack,
    scores,
    ...scoreBase(check, base, scores),
    config,
    baseConfig: baseText && JSON.parse(baseText),
  });

  const change = total - baseTotal;
  console.log(
    `${name}: ${total} ${check.unit} in ${scores.size} of ${sources.size} production source files; ceiling ${config.ceilings[name].ceiling}, ${change > 0 ? "+" : ""}${change} since ${base.slice(0, 9)}.`,
  );
  if (options.list) {
    for (const site of sites) {
      console.log(`  ${site.file}:${site.line}  ${site.detail}`);
    }
  }
  errors.push(...(check.findErrors?.(sources) ?? []));
  if (errors.length > 0) {
    for (const error of errors) console.error(`${name}: ${error}`);
    console.error(check.advice);
    process.exit(1);
  }
  if (lowerTo !== undefined) {
    console.log(
      `${name}: far enough under the ceiling to lower it to ${lowerTo} in ${CEILINGS_PATH}.`,
    );
  }
}
