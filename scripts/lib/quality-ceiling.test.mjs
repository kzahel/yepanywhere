import assert from "node:assert/strict";
import { test } from "node:test";
import { describeChoices, mergeCeilings } from "../merge-quality-ceilings.mjs";
import { evaluate, isProductionSource } from "./quality-ceiling.mjs";

const configOf = (ceiling, { reason, exemptions = [] } = {}) => ({
  ceilings: { probe: { ceiling, reason } },
  exemptions: exemptions.map((why) => ({
    check: "probe",
    file: "a",
    reason: why,
  })),
});
const REASON = "Urgent security fix, split next time.";

function check({ scores, base = scores, config, baseConfig, changed = [] }) {
  return evaluate({
    name: "probe",
    slack: 10,
    scores: new Map(Object.entries(scores)),
    baseScores: new Map(Object.entries(base)),
    changed: new Set(changed),
    config: config ?? configOf(1000),
    baseConfig,
  });
}

for (const [name, input, expected] of [
  ["small growth in one file", { scores: { a: 110 }, base: { a: 100 } }, []],
  [
    "large growth in one file",
    { scores: { a: 111 }, base: { a: 100 } },
    [/^a: score rose by 11 to 111/],
  ],
  ["a new file far over", { scores: { a: 90 }, base: {} }, [/^a: score rose/]],
  ["a move between files", { scores: { a: 10, b: 90 }, base: { a: 100 } }, []],
  [
    "growth paid for elsewhere",
    { scores: { a: 150, b: 10 }, base: { a: 100, b: 80 } },
    [],
  ],
  [
    "small growth over the ceiling",
    { scores: { a: 1001 }, base: { a: 1000 } },
    [/total 1001 is over the ceiling of 1000/],
  ],
]) {
  test(`${expected.length ? "rejects" : "accepts"} ${name}`, () => {
    const { errors } = check(input);
    assert.equal(errors.length, expected.length, errors.join("\n"));
    for (const [index, pattern] of expected.entries()) {
      assert.match(errors[index], pattern);
    }
  });
}

for (const [name, total, to, options, ok] of [
  ["a large drop with room", 700, 800, {}, true],
  ["the score just reached", 800, 800, {}, false],
  ["a small drop with room", 100, 900, {}, false],
  ["a raise without a reason", 900, 1100, {}, false],
  ["a raise with a reason", 900, 1100, { reason: REASON }, true],
]) {
  test(`${ok ? "accepts" : "rejects"} a ceiling set to ${name}`, () => {
    const { errors } = check({
      scores: { a: total },
      config: configOf(to, options),
      baseConfig: configOf(1000),
    });
    assert.equal(errors.length, ok ? 0 : 1, errors.join("\n"));
  });
}

test("suggests a lower ceiling only after a large improvement", () => {
  assert.equal(check({ scores: { a: 800 } }).lowerTo, undefined);
  assert.equal(check({ scores: { a: 765 } }).lowerTo, 850);
});

test("an exempted file passes until it is changed again", () => {
  const config = configOf(1000, { exemptions: [REASON] });
  const input = { scores: { a: 5000 }, base: { a: 100 }, config };
  assert.deepEqual(check(input).errors, []);
  const later = { ...input, baseConfig: config };
  assert.deepEqual(check(later).errors, []);
  assert.match(
    check({ ...later, changed: ["a"] }).errors[0],
    /exempted for an earlier fix/,
  );
  const again = configOf(1000, { exemptions: [`Another one. ${REASON}`] });
  assert.deepEqual(
    check({ ...later, config: again, changed: ["a"] }).errors,
    [],
  );
});

for (const [name, ours, theirs, expected] of [
  ["one side's change", 800, 1000, 800],
  ["the lower of two when it is a full step down", 800, 600, 600],
  ["the higher of two close reductions", 800, 750, 800],
  ["the lower when only one side raised it", 1200, 800, 800],
  ["the higher of two raises", 1200, 1100, 1200],
]) {
  test(`merging ceilings keeps ${name}`, () => {
    for (const [a, b] of [
      [ours, theirs],
      [theirs, ours],
    ]) {
      const merged = mergeCeilings(configOf(1000), configOf(a), configOf(b));
      assert.equal(merged.ceilings.probe.ceiling, expected);
      const notes = describeChoices(
        configOf(1000),
        configOf(a),
        configOf(b),
        merged,
      );
      assert.equal(notes.length, a === 1000 || b === 1000 ? 0 : 1);
    }
  });
}

test("merging keeps new exemptions and drops ones either side paid back", () => {
  const none = configOf(1000);
  const one = configOf(1000, { exemptions: [REASON] });
  assert.equal(mergeCeilings(none, none, one).exemptions.length, 1);
  assert.equal(mergeCeilings(one, none, one).exemptions.length, 0);
  assert.equal(mergeCeilings(one, one, none).exemptions.length, 0);
});

for (const [file, expected] of [
  ["packages/client/src/pages/SessionPage.tsx", true],
  ["packages/server/src/storage/worker.mjs", true],
  ["packages/client/src/pages/SessionPage.test.tsx", false],
  ["packages/client/src/hooks/__tests__/fixture.ts", false],
  ["packages/server/src/codex-protocol/generated/index.ts", false],
  ["packages/client/src/probe.test-support.ts", false],
  ["packages/client/src/vite-env.d.ts", false],
  ["packages/client/src/pages/SessionPage.module.css", false],
]) {
  test(`${expected ? "checks" : "skips"} ${file}`, () => {
    assert.equal(isProductionSource(file), expected);
  });
}
