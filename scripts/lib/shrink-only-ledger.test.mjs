import assert from "node:assert/strict";
import { test } from "node:test";
import {
  compareLedger,
  isProductionSource,
  lowerEntries,
} from "./shrink-only-ledger.mjs";

const FILE = "packages/probe/src/a.ts";
const reason = "Approved because the probe cannot be split any further.";

/** One file's comparison; `undefined` leaves the file out of that side. */
function compare({
  entry,
  current,
  before,
  introduced = false,
  exists = true,
}) {
  return compareLedger({
    metrics: ["max", "count"],
    entries: entry ? { [FILE]: entry } : {},
    current: new Map(current ? [[FILE, current]] : []),
    sources: new Map(exists ? [[FILE, ""]] : []),
    base: { rev: "BASE", files: before ? { [FILE]: before } : {}, introduced },
  });
}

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

test("accepts a file that matches its unchanged entry", () => {
  const same = { max: 60, count: 2 };
  assert.deepEqual(compare({ entry: same, current: same, before: same }), {
    errors: [],
    lowerable: [],
    stale: [],
  });
});

for (const [name, input, expected] of [
  [
    "an unrecorded file",
    { current: { max: 60, count: 1 } },
    /max 60, count 1 with no ledger entry/,
  ],
  [
    "growth of one metric while another shrinks",
    {
      entry: { max: 60, count: 2 },
      before: { max: 60, count: 2 },
      current: { max: 55, count: 3 },
    },
    /count 3 exceeds its recorded 2/,
  ],
  [
    "an entry raised since the base",
    {
      entry: { max: 70, count: 2 },
      before: { max: 60, count: 2 },
      current: { max: 70, count: 2 },
    },
    /entry raised since BASE without "raise": \{ "from": \{"max":60,"count":2\}/,
  ],
  [
    "an entry added since the base",
    { entry: { max: 70, count: 2 }, current: { max: 70, count: 2 } },
    /entry added since BASE without "raise": \{ "from": null/,
  ],
  [
    "a raise recorded against an older value",
    {
      entry: {
        max: 70,
        count: 2,
        raise: { from: { max: 50, count: 2 }, reason },
      },
      before: { max: 60, count: 2 },
      current: { max: 70, count: 2 },
    },
    /entry raised since BASE/,
  ],
  [
    "a raise without a real reason",
    {
      entry: { max: 70, count: 2, raise: { from: null, reason: "needed" } },
      current: { max: 70, count: 2 },
    },
    /entry added since BASE/,
  ],
  [
    "a malformed entry",
    { entry: { max: 60 }, current: { max: 60, count: 1 } },
    /must be positive integers/,
  ],
]) {
  test(`rejects ${name}`, () => {
    const { errors, lowerable } = compare(input);
    assert.equal(errors.length, 1);
    assert.match(errors[0], expected);
    assert.deepEqual(lowerable, []);
  });
}

test("accepts recorded raises and the ledger's own baseline", () => {
  const current = { max: 70, count: 2 };
  const before = { max: 60, count: 2 };
  for (const input of [
    { entry: { ...current, raise: { from: before, reason } }, before, current },
    { entry: { ...current, raise: { from: null, reason } }, current },
    { entry: current, current, introduced: true },
  ]) {
    assert.deepEqual(compare(input).errors, []);
  }
});

test("records only reductions", () => {
  const entries = {
    "b.ts": { max: 90, count: 3, raise: { from: null, reason } },
    "a.ts": { max: 60, count: 1 },
    "gone.ts": { max: 60, count: 1 },
    "kept.ts": { max: 60, count: 1 },
  };
  const result = compareLedger({
    metrics: ["max", "count"],
    entries,
    current: new Map([
      ["b.ts", { max: 90, count: 2 }],
      ["kept.ts", { max: 60, count: 1 }],
    ]),
    sources: new Map([
      ["a.ts", ""],
      ["b.ts", ""],
      ["kept.ts", ""],
    ]),
    base: { rev: "BASE", files: entries, introduced: false },
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.stale, ["gone.ts"]);
  assert.deepEqual(Object.entries(lowerEntries(entries, result)), [
    ["b.ts", { max: 90, count: 2, raise: { from: null, reason } }],
    ["kept.ts", { max: 60, count: 1 }],
  ]);
});
