import assert from "node:assert/strict";
import { test } from "node:test";
import { findDoubleCasts } from "./check-double-casts.mjs";

for (const [name, source, expected, file = "probe.ts"] of [
  ["a double cast", "const a = b as unknown as Foo;", 1],
  [
    "a cast split across lines",
    "const a = b as unknown as {\n  x: number;\n};\nconst c = (\n  d as unknown\n) as Foo;",
    2,
  ],
  ["parentheses", "use((b as unknown) as Foo);", 1],
  ["angle brackets", "const a = <Foo>(<unknown>b);", 1],
  ["a nested pair", "f((a as unknown as A).b as unknown as B);", 2],
  ["JSX", "const a = <A b={c as unknown as B} />;", 1, "probe.tsx"],
  ["widening alone", "const a = b as unknown; const c = b as Foo;", 0],
  ["another type's name", "const a = b as unknownish as Foo;", 0],
  [
    "comments and strings",
    '// b as unknown as Foo\nconst a = "b as unknown as Foo";',
    0,
  ],
]) {
  test(`counts ${expected} for ${name}`, () => {
    assert.equal(findDoubleCasts(file, source).length, expected);
  });
}

test("reports the line of the cast, not of the expression", () => {
  const [site] = findDoubleCasts(
    "probe.ts",
    "const a = {\n  b,\n} as unknown as Foo<\n  B\n>;",
  );
  assert.deepEqual(site, {
    file: "probe.ts",
    line: 3,
    score: 1,
    detail: "as unknown as Foo< B >",
  });
});
