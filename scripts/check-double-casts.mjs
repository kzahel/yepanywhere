#!/usr/bin/env node

import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { runQualityCheck } from "./lib/quality-ceiling.mjs";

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
          score: 1,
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
  --list         Print every double cast.
  --base <rev>   Measure growth from <rev>. Also read from SOURCE_BUDGET_BASE.
                 Defaults to where HEAD left origin/main.
  -h, --help     Show help.

"value as unknown as Type" turns off type checking for that value. The total
has a ceiling in scripts/quality-ceilings.json, and one change may add one to a
file unless the total stays level or falls.

Read topics/typescript-module-boundary-refactor.md#growth-guard before editing
the ceiling.
`;

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await runQualityCheck({
    name: "double-casts",
    unit: "double casts",
    slack: 1,
    usage: USAGE,
    advice:
      "`as unknown as` hides a type mismatch from the compiler. Type the source, narrow with a guard, or parse with a schema.",
    findSites: (sources) =>
      [...sources].flatMap(([file, source]) => findDoubleCasts(file, source)),
  });
}
