import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  findComplexFunctions,
  findComplexFunctionsInText,
  findSuppressions,
  MAX_COMPLEXITY,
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
  assert.deepEqual(
    sites.map(({ score }) => score),
    [1, 9],
  );
});

test("scores text that is not checked out", () => {
  const [site] = findComplexFunctionsInText(
    new Map([["packages/a/src/a.ts", branches("a", MAX_COMPLEXITY + 4)]]),
  );
  assert.equal(site.file, "packages/a/src/a.ts");
  assert.equal(site.score, 4);
});

test("fails on a file Biome cannot parse instead of passing it", () => {
  assert.throws(
    () => scan({ "broken.ts": "export function broken( {" }),
    /complexity report is unusable/,
  );
});

const RULE = "lint/complexity/noExcessiveCognitiveComplexity";

/** Whether Biome reports a complex function, and whether the check objects. */
function outcomes(comments) {
  const files = Object.fromEntries(
    comments.map((comment, index) => [
      `${index}.ts`,
      `${comment}\n${branches("worst", MAX_COMPLEXITY + 9)}`,
    ]),
  );
  const reported = new Set(scan(files).map((site) => site.file));
  return comments.map((comment, index) => ({
    comment,
    reported: reported.has(`${index}.ts`),
    rejected: findSuppressions("a.ts", files[`${index}.ts`]).length > 0,
  }));
}

test("rejects every suppression with which Biome hides a function", () => {
  const comments = [RULE, "lint/complexity", "lint"].flatMap((category) =>
    ["", "-all", "-start"].map(
      (form) => `// biome-ignore${form} ${category}: reason`,
    ),
  );
  comments.push(
    `/* biome-ignore-all ${RULE}: reason */`,
    `/**\n * biome-ignore-all ${RULE}: reason\n */`,
    `//biome-ignore-all\t${RULE}  :reason`,
    `// biome-ignore-all lint/a11y/useButtonType ${RULE}: reason`,
    "// biome-ignore-all lint/a11y/useButtonType(a:b) lint: reason",
    `// biome-ignore-all ${RULE}(worst): reason`,
    "// biome-ignore-all lint(complexity/useRegexLiterals): reason",
  );
  assert.deepEqual(
    outcomes(comments),
    comments.map((comment) => ({ comment, reported: false, rejected: true })),
  );
});

test("leaves suppressions of other rules alone", () => {
  const comments = [
    "// biome-ignore lint/complexity/useRegexLiterals: lint is wrong here",
    "// biome-ignore-all lint/a11y/useButtonType lint/style/useConst: lint",
    "// biome-ignore-all assist: reason",
  ];
  assert.deepEqual(
    outcomes(comments),
    comments.map((comment) => ({ comment, reported: true, rejected: false })),
  );
});

test("reports the line of the suppression", () => {
  assert.deepEqual(
    findSuppressions("a.ts", `const a = 1;\n// biome-ignore ${RULE}: x\n`),
    [{ file: "a.ts", line: 2 }],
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
