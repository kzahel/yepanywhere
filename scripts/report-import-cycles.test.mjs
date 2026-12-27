import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildGraph,
  findCycleGroups,
  suggestTypeMoves,
} from "./lib/import-cycles.mjs";
import { gapPath, reportPackage } from "./report-import-cycles.mjs";

const at = (name) => `packages/server/src/${name}.ts`;
const graphOf = (files) =>
  buildGraph(
    new Map(Object.entries(files).map(([name, text]) => [at(name), text])),
  );
/** `size` files in one ring of type-only imports. */
const ring = (size) =>
  graphOf(
    Object.fromEntries(
      Array.from({ length: size }, (_, index) => [
        `f${index}`,
        `import type { T } from "./f${(index + 1) % size}.js";`,
      ]),
    ),
  );
const report = (graph, options = {}) =>
  reportPackage({ name: "server", graph, hasGap: false, ...options });

test("groups files through type-only imports and re-exports", () => {
  const graph = graphOf({
    a: `import type { B } from "./b.js"; import fs from "node:fs";`,
    b: `export { c } from "./dir/index.js";`,
    "dir/index": `import { type A } from "../a.js";`,
    leaf: `import { a } from "./a.js";`,
  });
  assert.deepEqual(findCycleGroups(graph), [
    [at("a"), at("b"), at("dir/index")],
  ]);
});

test("counts inline import types but not dynamic imports", () => {
  const graph = graphOf({
    a: `interface A { nested?: { list: readonly import("./b.js").B.Inner[] } }`,
    b: `let load: typeof import("./c.js");`,
    c: `import type { A } from "./a.js"; const lazy = () => import("./d.js");`,
    d: `import { c } from "./c.js";`,
  });
  assert.deepEqual(findCycleGroups(graph), [[at("a"), at("b"), at("c")]]);
  assert.deepEqual(graph.get(at("a")).get(at("b")), {
    names: ["B"],
    erased: true,
  });
});

test("suggests moving a type, never a runtime import", () => {
  const graph = graphOf({
    base: `import type { Sub } from "./sub.js";`,
    sub: `import { Base } from "./base.js";`,
  });
  assert.deepEqual(suggestTypeMoves(graph, 5), [
    { file: at("sub"), names: ["Sub"], largestAfter: 0 },
  ]);
});

test("an import with any runtime name is not a type-only edge", () => {
  const graph = graphOf({
    a: `import { type B, b } from "./b.js";`,
    b: `import { a } from "./a.js";`,
  });
  assert.equal(findCycleGroups(graph).length, 1);
  assert.deepEqual(suggestTypeMoves(graph, 5), []);
});

test("small unchanged groups get one line", () => {
  const graph = ring(4);
  assert.deepEqual(report(graph, { base: graph }), [
    "server: largest group 4 files, 4 files in cycles",
  ]);
});

test("growth names the imports that caused it", () => {
  const lines = report(ring(6), { base: ring(0) });
  assert.match(
    lines[0],
    /^INVESTIGATE {2}server: largest group 6 files \(\+6\)/,
  );
  assert.match(lines[1], /new import in a cycle: f0\.ts -> f1\.ts \(T\)/);
});

test("a recorded gap leaves only the count, its change and the path", () => {
  const graph = ring(120);
  const [first, second] = report(graph);
  assert.match(first, /^OPEN A GAP/);
  assert.match(second, /gaps\/import-cycle-server\.md/);
  assert.deepEqual(report(graph, { base: ring(90), hasGap: true }), [
    `server: largest group 120 files (+30), 120 files in cycles; tracked in ${gapPath("server")}`,
  ]);
});
