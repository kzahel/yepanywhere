import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  findComplexFunctions,
  MAX_COMPLEXITY,
  measure,
  parseReport,
} from "./check-function-complexity.mjs";

/** `count` sequential branches: cognitive complexity is exactly `count`. */
const branches = (name, count) =>
  `export function ${name}(x: number) {\n${"  if (x) x--;\n".repeat(count)}  return x;\n}\n`;

function scan(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "ya-complexity-test-"));
  try {
    for (const [name, source] of Object.entries(files)) {
      writeFileSync(path.join(dir, name), source);
    }
    return findComplexFunctions(Object.keys(files), dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("finds each function over the threshold and none at it", () => {
  const sites = scan({
    "at.ts": branches("at", MAX_COMPLEXITY),
    "over.ts":
      branches("over", MAX_COMPLEXITY + 1) +
      branches("under", 3) +
      branches("worst", MAX_COMPLEXITY + 9),
  });
  assert.deepEqual(
    sites.map(({ file, complexity }) => [file, complexity]),
    [
      ["over.ts", MAX_COMPLEXITY + 1],
      ["over.ts", MAX_COMPLEXITY + 9],
    ],
  );
  assert.deepEqual(measure(sites), {
    maxComplexity: MAX_COMPLEXITY + 9,
    functions: 2,
  });
});

test("fails on a file Biome cannot parse instead of passing it", () => {
  assert.throws(
    () => scan({ "broken.ts": "export function broken( {" }),
    /complexity report is unusable/,
  );
});

const report = (diagnostics, summary = {}) =>
  JSON.stringify({
    summary: { unchanged: 1, diagnosticsNotPrinted: 0, ...summary },
    diagnostics,
  });

for (const [name, stdout, expected] of [
  ["an unchecked file", report([], { unchanged: 0 }), /0 of 1 files/],
  [
    "withheld diagnostics",
    report([], { diagnosticsNotPrinted: 4 }),
    /withheld 4 diagnostics/,
  ],
  [
    "a reworded message",
    report([
      {
        category: "lint/complexity/noExcessiveCognitiveComplexity",
        severity: "error",
        message: "This function is too complex.",
        location: { path: "a.ts", start: { line: 1 } },
      },
    ]),
    /unrecognized .* message/,
  ],
]) {
  test(`rejects a report with ${name}`, () => {
    assert.throws(() => parseReport(stdout, 1), expected);
  });
}
