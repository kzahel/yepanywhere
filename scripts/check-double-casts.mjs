#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { runLedgerCheck } from "./lib/shrink-only-ledger.mjs";

const TYPESCRIPT_SOURCE = /\.(?:ts|tsx|mts|cts)$/;
const UNKNOWN_CAST = /\bas\s+unknown\b|<\s*unknown\s*>/;

/** Every `value as unknown as Type` in one file, however it is wrapped. */
export function findDoubleCasts(file, source) {
  if (!TYPESCRIPT_SOURCE.test(file) || !UNKNOWN_CAST.test(source)) return [];
  const sourceFile = ts.createSourceFile(
    file,
    source,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const sites = [];
  const visit = (node) => {
    if (ts.isAssertionExpression(node)) {
      let inner = node.expression;
      while (ts.isParenthesizedExpression(inner)) inner = inner.expression;
      if (
        ts.isAssertionExpression(inner) &&
        inner.type.kind === ts.SyntaxKind.UnknownKeyword
      ) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(
          inner.type.getStart(),
        );
        sites.push({
          file,
          line: line + 1,
          detail: `as unknown as ${node.type.getText().replace(/\s+/g, " ")}`,
        });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return sites;
}

const USAGE = `Usage: node scripts/check-double-casts.mjs [options]

Options:
  --record       Lower entries to the current counts and retire files with no
                 double cast left. Never adds or raises.
  --list         Print every double cast.
  --base <rev>   Compare raises against <rev> instead of HEAD. Also read from
                 SOURCE_BUDGET_BASE. An unavailable base fails the check.
  -h, --help     Show help.

"value as unknown as Type" turns off type checking for that value. A
production file may not hold more of them than scripts/double-cast-budgets.json
records.

Read topics/typescript-module-boundary-refactor.md#function-and-cast-ledgers
before editing the ledger.
`;

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runLedgerCheck({
    name: "double-casts",
    command: "casts:check",
    ledger: "scripts/double-cast-budgets.json",
    metrics: ["count"],
    usage: USAGE,
    advice:
      "`as unknown as` hides a type mismatch from the compiler. Type the source, narrow with a guard, or parse with a schema. A new or raised entry needs maintainer approval.",
    findSites: (sources) =>
      [...sources].flatMap(([file, source]) => findDoubleCasts(file, source)),
    measure: (sites) => ({ count: sites.length }),
  });
}
