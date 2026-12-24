#!/usr/bin/env node

import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildGraph,
  findAddedCycleImports,
  suggestTypeMoves,
  summarize,
} from "./lib/import-cycles.mjs";
import {
  isProductionSource,
  readProductionSources,
  repoRoot,
} from "./lib/shrink-only-ledger.mjs";

const PACKAGES = ["server", "client", "shared"];
const SOURCE_PATHSPEC = PACKAGES.map((name) => `packages/${name}/src`);
const DEFAULT_MOVES = 3;
const MAX_ADDED_SHOWN = 5;
const MAX_NAMES_SHOWN = 4;

/**
 * Highest matching row wins. `largest` is the file count of a package's
 * largest cycle group; `growth` is its increase since the base. Explained in
 * topics/import-cycle-report.md#thresholds.
 */
export const LEVELS = [
  { name: "OPEN A GAP", largest: 100, growth: 20 },
  { name: "INVESTIGATE", largest: 50, growth: 5 },
];

export function levelFor({ largest, growth }) {
  return LEVELS.find(
    (level) => largest >= level.largest || growth >= level.growth,
  );
}

export function gapPath(name) {
  return `gaps/import-cycle-${name}.md`;
}

function listNames(names) {
  const shown = names.slice(0, MAX_NAMES_SHOWN).join(", ");
  const hidden = names.length - MAX_NAMES_SHOWN;
  return hidden > 0 ? `${shown} and ${hidden} more` : shown;
}

function describeImport({ from, to, names }, name) {
  const short = (file) => file.replace(`packages/${name}/src/`, "");
  return `${short(from)} -> ${short(to)} (${listNames(names) || "side effects"})`;
}

/** Report lines for one package. `base` is absent when nothing was compared. */
export function reportPackage({ name, graph, base, hasGap, moves }) {
  const { largest, files } = summarize(graph);
  const growth = base ? largest - summarize(base).largest : 0;
  const level = levelFor({ largest, growth });
  const change = growth === 0 ? "" : ` (${growth > 0 ? "+" : ""}${growth})`;
  const counts = `${name}: largest group ${largest} files${change}, ${files} files in cycles`;
  const lines = [];
  if (hasGap) {
    lines.push(`${counts}; tracked in ${gapPath(name)}`);
  } else if (level) {
    lines.push(`${level.name}  ${counts}`);
    if (level === LEVELS[0]) lines.push(`  record it in ${gapPath(name)}`);
  } else {
    lines.push(counts);
  }
  if (level && !hasGap && growth > 0) {
    const added = findAddedCycleImports(graph, base);
    for (const edge of added.slice(0, MAX_ADDED_SHOWN)) {
      lines.push(`  new import in a cycle: ${describeImport(edge, name)}`);
    }
    if (added.length > MAX_ADDED_SHOWN) {
      lines.push(`  and ${added.length - MAX_ADDED_SHOWN} more`);
    }
  }
  const wanted = moves ?? (level && !hasGap ? DEFAULT_MOVES : 0);
  for (const move of suggestTypeMoves(graph, wanted)) {
    const file = move.file.replace(`packages/${name}/src/`, "");
    lines.push(
      `  candidate: declare ${listNames(move.names)} outside ${file}, leaving ${move.largestAfter}`,
    );
  }
  return lines;
}

const USAGE = `Usage: node scripts/report-import-cycles.mjs [options]

Options:
  --base <rev>   Show growth since <rev>. Defaults to where the reported
                 revision left origin/main. Skipped when unavailable.
  --head <rev>   Report on <rev> instead of the working tree.
  --moves <n>    List <n> candidate moves for every package.
  -h, --help     Show help.

Counts files that depend on each other when type-only imports are included.
Advisory: findings never change the exit status.

Read topics/import-cycle-report.md for the thresholds and what to do.
`;

function parseArgs(argv) {
  const options = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "-h" || arg === "--help") {
      console.log(USAGE);
      process.exit(0);
    }
    const value = argv[index + 1];
    if (["--base", "--head"].includes(arg) && value) {
      options[arg.slice(2)] = value;
    } else if (arg === "--moves" && /^\d+$/.test(value ?? "")) {
      options.moves = Number(value);
    } else {
      console.error(`Unknown argument: ${arg}`);
      console.log(USAGE);
      process.exit(2);
    }
    index += 1;
  }
  return options;
}

function git(args, input) {
  return execFileSync("git", args, {
    cwd: repoRoot,
    input,
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** Production source text at a revision, read in one Git process. */
function readSourcesAt(rev) {
  const files = git([
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    rev,
    "--",
    ...SOURCE_PATHSPEC,
  ])
    .toString("utf8")
    .split("\0")
    .filter(isProductionSource);
  const output = git(
    ["cat-file", "--batch"],
    files.map((file) => `${rev}:${file}\n`).join(""),
  );
  const sources = new Map();
  let offset = 0;
  for (const file of files) {
    const headerEnd = output.indexOf("\n", offset);
    const size = Number(
      output.toString("utf8", offset, headerEnd).split(" ")[2],
    );
    const start = headerEnd + 1;
    sources.set(file, output.toString("utf8", start, start + size));
    offset = start + size + 1;
  }
  return sources;
}

function resolveBase({ base, head = "HEAD" }) {
  try {
    return base
      ? git(["rev-parse", "--verify", "--quiet", `${base}^{commit}`])
          .toString()
          .trim()
      : git(["merge-base", head, "origin/main"]).toString().trim();
  } catch {
    return undefined;
  }
}

function packageGraph(sources, name) {
  const prefix = `packages/${name}/src/`;
  return buildGraph(
    new Map([...sources].filter(([file]) => file.startsWith(prefix))),
  );
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const sources = options.head
    ? readSourcesAt(options.head)
    : await readProductionSources();
  const base = resolveBase(options);
  const baseSources = base && readSourcesAt(base);
  console.log(
    `Import cycles, type-only imports included (${base ? `change since ${base.slice(0, 9)}` : "no base to compare"}; advisory):`,
  );
  for (const name of PACKAGES) {
    const lines = reportPackage({
      name,
      graph: packageGraph(sources, name),
      base: baseSources && packageGraph(baseSources, name),
      hasGap: existsSync(path.join(repoRoot, gapPath(name))),
      moves: options.moves,
    });
    for (const line of lines) console.log(`  ${line}`);
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
