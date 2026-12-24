#!/usr/bin/env node

import { runQualityCheck } from "./lib/quality-ceiling.mjs";

const MAX_LINES = 1500;
const SLACK = 100;

function lineCount(text) {
  if (text.length === 0) return 0;
  const newlines = text.match(/\n/g)?.length ?? 0;
  return newlines + (text.endsWith("\n") ? 0 : 1);
}

const USAGE = `Usage: node scripts/check-source-file-budgets.mjs [options]

Options:
  --list         Print every file over ${MAX_LINES} lines, longest first.
  --base <rev>   Measure growth from <rev>. Also read from SOURCE_BUDGET_BASE.
                 Defaults to where HEAD left origin/main.
  -h, --help     Show help.

A production source file over ${MAX_LINES} lines scores the excess. The total has a
ceiling in scripts/quality-ceilings.json, and one change may add ${SLACK} to a file
unless the total stays level or falls.

Read topics/typescript-module-boundary-refactor.md#growth-guard before editing
the ceiling.
`;

await runQualityCheck({
  name: "source-file-size",
  unit: `lines over ${MAX_LINES}`,
  slack: SLACK,
  usage: USAGE,
  advice:
    "Put new behavior in a domain-named module and keep only wiring in the large file. When splitting it, move a whole responsibility and aim well under the limit.",
  findSites: (sources) =>
    [...sources]
      .map(([file, text]) => ({ file, lines: lineCount(text) }))
      .filter(({ lines }) => lines > MAX_LINES)
      .sort((a, b) => b.lines - a.lines)
      .map(({ file, lines }) => ({
        file,
        line: 1,
        score: lines - MAX_LINES,
        detail: `${lines} lines`,
      })),
});
