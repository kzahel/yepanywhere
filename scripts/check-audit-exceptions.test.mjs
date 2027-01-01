import assert from "node:assert/strict";
import test from "node:test";
import { exceptionProblems } from "./check-audit-exceptions.mjs";

const A = "GHSA-2222-3333-4444";
const B = "GHSA-5555-6666-7777";
const doc = (...rows) =>
  [
    "### Known-unreachable advisories",
    "",
    "| Advisory | Why unreachable | Recheck | Revisit when |",
    "|---|---|---|---|",
    ...rows,
    "",
    "Anything not on this list is untriaged.",
  ].join("\n");
const workspace = (...ids) =>
  `auditConfig:\n  ignoreGhsas:\n${ids.map((id) => `    - ${id}\n`).join("")}\n`;

test("accepts ignores whose rows say how and when they were checked", () => {
  assert.deepEqual(
    exceptionProblems({
      doc: doc(`| x (${A}, ${B}) | why | \`pnpm why x\` (2027-01-01) | y |`),
      workspace: workspace(A),
      site: `["https://github.com/advisories/${B}", "x"]`,
    }),
    [],
  );
});

test("names an ignore without a row, a row without an ignore and a bare reason", () => {
  const problems = exceptionProblems({
    doc: doc(`| x (${A}) | why | looked at it | y |`),
    workspace: workspace(B),
    site: "",
  }).join("\n");
  assert.match(problems, new RegExp(`${B} is ignored without a row`));
  assert.match(problems, new RegExp(`${A} has a row but is not ignored`));
  assert.match(problems, new RegExp(`${A} has no command in Recheck`));
  assert.match(problems, new RegExp(`${A} has no date in Recheck`));
});
