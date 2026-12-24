import { execFileSync } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Per-file ledgers of accepted debt in production sources, used by
 * scripts/check-function-complexity.mjs and scripts/check-double-casts.mjs.
 * Each entry records one or more numeric metrics for a file. A file may not
 * exceed its entry, `--record` only lowers or retires entries, and raising or
 * adding one needs a "raise" record that survives comparison with the base
 * revision. Contract:
 * topics/typescript-module-boundary-refactor.md#function-and-cast-ledgers
 */
export const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

// Same production-source scope as scripts/check-source-file-budgets.mjs.
const SOURCE_PATHSPEC = ":(glob)packages/*/src/**";
const SOURCE_EXTENSION = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const EXCLUDED_SOURCE =
  /(?:\/__tests__\/|\/test\/|\/tests\/|\/generated\/|\.test\.|\.spec\.|\.test-support\.|\.d\.ts$)/;
const MIN_REASON_LENGTH = 20;

export function isProductionSource(file) {
  return SOURCE_EXTENSION.test(file) && !EXCLUDED_SOURCE.test(`/${file}`);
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

/** Production source text by path, skipping files deleted but still indexed. */
export async function readProductionSources() {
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
  const files = [...new Set(output.split("\0"))]
    .filter(isProductionSource)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sources = new Map();
  for (const file of files) {
    try {
      sources.set(file, await readFile(path.join(repoRoot, file), "utf8"));
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
  }
  return sources;
}

/**
 * Entries at the comparison revision. `introduced` means the revision predates
 * the ledger, so the entries being added are the baseline itself.
 */
function readBaseLedger(ledgerRelativePath, baseOption) {
  const rev = baseOption ?? "HEAD";
  if (!gitSucceeds(["rev-parse", "--verify", "--quiet", `${rev}^{commit}`])) {
    if (baseOption !== undefined) {
      throw new Error(
        `base revision ${rev} is not available; fetch it before running the check`,
      );
    }
    // A repository with no commits yet has nothing to compare against.
    return { rev, files: {}, introduced: true };
  }
  if (!gitSucceeds(["cat-file", "-e", `${rev}:${ledgerRelativePath}`])) {
    return { rev, files: {}, introduced: true };
  }
  const parsed = JSON.parse(git(["show", `${rev}:${ledgerRelativePath}`]));
  return { rev, files: parsed.files ?? {}, introduced: false };
}

function describe(metrics, values) {
  return metrics.map((metric) => `${metric} ${values[metric]}`).join(", ");
}

function pick(metrics, values) {
  return Object.fromEntries(metrics.map((metric) => [metric, values[metric]]));
}

function hasRaiseRecord(metrics, entry, from) {
  const raise = entry.raise;
  if (raise === null || typeof raise !== "object") return false;
  const sameFrom =
    from === null
      ? raise.from === null
      : metrics.every((metric) => raise.from?.[metric] === from[metric]);
  return (
    sameFrom &&
    typeof raise.reason === "string" &&
    raise.reason.trim().length >= MIN_REASON_LENGTH
  );
}

/**
 * Compare current per-file metrics with the ledger. `lowerable` entries may
 * shrink to `current`, or be retired when it is undefined; `stale` ones name a
 * file that no longer exists, which fails until `--record` retires them.
 */
export function compareLedger({ metrics, entries, current, sources, base }) {
  const errors = [];
  const lowerable = [];
  const stale = [];
  for (const [file, values] of current) {
    if (!Object.hasOwn(entries, file)) {
      errors.push(`${file}: ${describe(metrics, values)} with no ledger entry`);
    }
  }
  for (const [file, entry] of Object.entries(entries)) {
    if (
      !metrics.every(
        (metric) => Number.isInteger(entry?.[metric]) && entry[metric] > 0,
      )
    ) {
      errors.push(`${file}: ${metrics.join(", ")} must be positive integers`);
      continue;
    }
    if (!sources.has(file)) {
      stale.push(file);
      continue;
    }

    const from = base.files[file] ? pick(metrics, base.files[file]) : null;
    const raised = from
      ? metrics.some((metric) => entry[metric] > from[metric])
      : !base.introduced;
    if (raised && !hasRaiseRecord(metrics, entry, from)) {
      errors.push(
        `${file}: entry ${from ? "raised" : "added"} since ${base.rev} without "raise": { "from": ${JSON.stringify(from)}, "reason": "<why it cannot be avoided>" }`,
      );
    }

    const values = current.get(file);
    const grown = values
      ? metrics.filter((metric) => values[metric] > entry[metric])
      : [];
    for (const metric of grown) {
      errors.push(
        `${file}: ${metric} ${values[metric]} exceeds its recorded ${entry[metric]}`,
      );
    }
    if (
      grown.length === 0 &&
      (!values || metrics.some((metric) => values[metric] < entry[metric]))
    ) {
      lowerable.push({ file, entry: pick(metrics, entry), current: values });
    }
  }
  return { errors, lowerable, stale };
}

/** Entries after `--record`: never raised, never added. */
export function lowerEntries(entries, { lowerable, stale }) {
  const next = { ...entries };
  for (const file of stale) delete next[file];
  for (const { file, current } of lowerable) {
    if (current) next[file] = { ...next[file], ...current };
    else delete next[file];
  }
  return Object.fromEntries(
    Object.entries(next).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
  );
}

function parseArgs(argv, usage) {
  const options = { record: false, list: false, base: undefined };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      console.log(usage);
      process.exit(0);
    }
    if (arg === "--record") {
      options.record = true;
    } else if (arg === "--list") {
      options.list = true;
    } else if (arg === "--base" && index + 1 < argv.length) {
      options.base = argv[++index];
    } else {
      console.error(`Unknown argument: ${arg}`);
      console.log(usage);
      process.exit(2);
    }
  }
  // One base revision serves every shrink-only budget in `pnpm lint`.
  const envBase = process.env.SOURCE_BUDGET_BASE?.trim();
  if (options.base === undefined && envBase && !/^0+$/.test(envBase)) {
    options.base = envBase;
  }
  return options;
}

/**
 * Run one ledger check as a command.
 *
 * @param {object} check
 * @param {string} check.name Prefix for its messages.
 * @param {string} check.command The pnpm script that owns `--record`.
 * @param {string} check.ledger Repo-relative ledger path.
 * @param {string[]} check.metrics Metric names in each entry.
 * @param {string} check.usage Help text.
 * @param {string} check.advice Printed after any failure.
 * @param {(sources: Map<string, string>) => { file: string, line: number, detail: string }[]} check.findSites
 * @param {(sites: object[]) => Record<string, number>} check.measure Metrics of one file's sites.
 * @param {(sources: Map<string, string>) => string[]} [check.findErrors] Failures no ledger entry can accept.
 */
export async function runLedgerCheck(check) {
  const { name, metrics } = check;
  const options = parseArgs(process.argv.slice(2), check.usage);
  const ledgerPath = path.join(repoRoot, check.ledger);
  const ledger = JSON.parse(await readFile(ledgerPath, "utf8"));
  const entries = ledger.files ?? {};
  const sources = await readProductionSources();
  const sites = check.findSites(sources);
  const current = new Map(
    [...Map.groupBy(sites, (site) => site.file)].map(([file, fileSites]) => [
      file,
      check.measure(fileSites),
    ]),
  );

  let base;
  try {
    base = readBaseLedger(check.ledger, options.base);
  } catch (error) {
    console.error(`${name}: ${error.message}`);
    process.exit(1);
  }

  console.log(
    `${name}: ${sites.length} sites in ${current.size} of ${sources.size} production source files (raises compared with ${base.rev}).`,
  );
  if (options.list) {
    for (const site of sites) {
      console.log(`  ${site.file}:${site.line}  ${site.detail}`);
    }
  }

  const { errors, lowerable, stale } = compareLedger({
    metrics,
    entries,
    current,
    sources,
    base,
  });
  errors.push(...(check.findErrors?.(sources) ?? []));
  if (!options.record) {
    for (const file of stale) {
      errors.push(
        `${file}: ledger entry has no matching production source file; run pnpm ${check.command} --record to retire it`,
      );
    }
  }
  if (errors.length > 0) {
    for (const error of errors) console.error(`${name}: ${error}`);
    console.error(check.advice);
    process.exit(1);
  }

  const changes = [
    ...lowerable.map(({ file, entry, current: values }) =>
      values
        ? `${file} (${describe(metrics, entry)} -> ${describe(metrics, values)})`
        : `${file} (retire)`,
    ),
    ...stale.map((file) => `${file} (retire)`),
  ];
  if (changes.length === 0) {
    if (options.record) console.log(`${name}: the ledger already matches.`);
    return;
  }
  if (!options.record) {
    console.log(
      `${name}: below the ledger; run pnpm ${check.command} --record to ratchet ${changes.join(", ")}.`,
    );
    return;
  }
  ledger.files = lowerEntries(entries, { lowerable, stale });
  ledger.updated = new Date().toISOString().slice(0, 10);
  await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, "utf8");
  console.log(`${name}: lowered or retired ${changes.join(", ")}.`);
}
