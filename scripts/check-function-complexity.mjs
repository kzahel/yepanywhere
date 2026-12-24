#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { repoRoot, runLedgerCheck } from "./lib/shrink-only-ledger.mjs";

// Fixed here rather than in the ledger, so raising it is a reviewed code
// change instead of a one-number JSON edit that would disable the ceiling.
export const MAX_COMPLEXITY = 50;
const RULE = "lint/complexity/noExcessiveCognitiveComplexity";
const MAX_WINDOWS_COMMAND_CHARS = 24_000;
// `biome-ignore`, `-all` or `-start`, then any categories up to the reason, one
// of which is the rule, its group or all of `lint`. `lint(value)` is all of it.
const COVERING_SUPPRESSION =
  /biome-ignore(?:-all|-start)?\s(?:\([^)\n]*\)|[^:\n(])*?(?<![\w/])lint(?:\/complexity(?:\/noExcessiveCognitiveComplexity)?)?(?![\w/])/;

const BIOME_CONFIG = {
  root: true,
  vcs: { enabled: false },
  // The default 1 MiB ceiling skips a larger file without failing.
  files: { maxSize: 64 * 1024 * 1024 },
  linter: {
    enabled: true,
    rules: {
      preset: "none",
      complexity: {
        noExcessiveCognitiveComplexity: {
          level: "error",
          options: { maxAllowedComplexity: MAX_COMPLEXITY },
        },
      },
    },
  },
};

/**
 * Over-threshold functions in one Biome JSON report. Throws on anything that
 * would otherwise read as "no complex functions": an unparsable report, a file
 * Biome did not check, a syntax error, or a reworded diagnostic.
 */
export function parseReport(stdout, fileCount) {
  const { summary, diagnostics } = JSON.parse(stdout);
  if (summary.unchanged !== fileCount || summary.diagnosticsNotPrinted !== 0) {
    throw new Error(
      `Biome reported on ${summary.unchanged} of ${fileCount} files and withheld ${summary.diagnosticsNotPrinted} diagnostics`,
    );
  }
  const sites = [];
  for (const { category, severity, message, location } of diagnostics) {
    if (category !== RULE) {
      // Suppressions of rules this config turns off are reported as warnings.
      if (severity !== "error") continue;
      throw new Error(`${location?.path}: ${category}: ${message}`);
    }
    const complexity = Number(/complexity of (\d+)/.exec(message)?.[1]);
    if (!Number.isInteger(complexity)) {
      throw new Error(`unrecognized ${RULE} message: ${message}`);
    }
    sites.push({
      file: location.path.replaceAll("\\", "/"),
      line: location.start.line,
      complexity,
      detail: `complexity ${complexity}`,
    });
  }
  return sites;
}

/**
 * Suppression comments that hide a function from this check. Biome drops the
 * diagnostic without a trace, and `pnpm lint` reports only an unused
 * single-line form, so the comment itself has to fail.
 */
export function findSuppressions(file, source) {
  if (!source.includes("biome-ignore")) return [];
  return source
    .split("\n")
    .flatMap((text, index) =>
      COVERING_SUPPRESSION.test(text) ? [{ file, line: index + 1 }] : [],
    );
}

function chunkForCommandLine(files) {
  if (process.platform !== "win32") return [files];
  const chunks = [[]];
  let length = 0;
  for (const file of files) {
    if (length + file.length + 3 > MAX_WINDOWS_COMMAND_CHARS) {
      chunks.push([]);
      length = 0;
    }
    chunks.at(-1).push(file);
    length += file.length + 3;
  }
  return chunks;
}

export function findComplexFunctions(files, cwd = repoRoot) {
  const configDir = mkdtempSync(path.join(tmpdir(), "ya-complexity-"));
  try {
    writeFileSync(
      path.join(configDir, "biome.json"),
      JSON.stringify(BIOME_CONFIG),
    );
    return chunkForCommandLine(files).flatMap((chunk) => {
      const result = spawnSync(
        process.execPath,
        [
          path.join(repoRoot, "scripts/biome.cjs"),
          "lint",
          `--config-path=${configDir}`,
          "--max-diagnostics=none",
          "--reporter=json",
          ...chunk,
        ],
        { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
      );
      if (result.error) throw result.error;
      try {
        return parseReport(result.stdout, chunk.length);
      } catch (error) {
        throw new Error(
          `Biome's complexity report is unusable: ${error.message}\n${result.stderr}`,
        );
      }
    });
  } finally {
    rmSync(configDir, { recursive: true, force: true });
  }
}

export function measure(sites) {
  return {
    maxComplexity: Math.max(...sites.map((site) => site.complexity)),
    functions: sites.length,
  };
}

const USAGE = `Usage: node scripts/check-function-complexity.mjs [options]

Options:
  --record       Lower entries to the current values and retire files with no
                 function over ${MAX_COMPLEXITY}. Never adds or raises.
  --list         Print every function over the threshold.
  --base <rev>   Compare raises against <rev> instead of HEAD. Also read from
                 SOURCE_BUDGET_BASE. An unavailable base fails the check.
  -h, --help     Show help.

A production function's cognitive complexity (Biome's
noExcessiveCognitiveComplexity) may not exceed ${MAX_COMPLEXITY}, except in a file recorded
in scripts/function-complexity-budgets.json. A recorded file may not exceed
its maxComplexity or gain functions over the threshold. A biome-ignore comment
covering the rule, lint/complexity or all of lint is rejected.

Read topics/typescript-module-boundary-refactor.md#function-and-cast-ledgers
before editing the ledger.
`;

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runLedgerCheck({
    name: "function-complexity",
    command: "complexity:check",
    ledger: "scripts/function-complexity-budgets.json",
    metrics: ["maxComplexity", "functions"],
    usage: USAGE,
    advice: `Functions over ${MAX_COMPLEXITY} are frozen. Extract a named function or custom hook for the new behavior instead of adding branches; --list prints each one's line. A new or raised entry needs maintainer approval.`,
    findSites: (sources) => findComplexFunctions([...sources.keys()]),
    findErrors: (sources) =>
      [...sources]
        .flatMap(([file, source]) => findSuppressions(file, source))
        .map(
          ({ file, line }) =>
            `${file}:${line}: a biome-ignore comment hides function complexity from this check; remove it, or name only the other rule it is for`,
        ),
    measure,
  });
}
