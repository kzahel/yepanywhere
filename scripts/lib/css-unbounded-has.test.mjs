import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { unboundedHasSelectors } from "./css-unbounded-has.mjs";

// Follows measurements in Chromium: how many elements each kind of selector
// restyles when one is inserted elsewhere on the page.
const rejected = [
  ".a:has(.b) > :first-child {}",
  ".a:has(.b) > * {}",
  ".a:has(.b) > :not(.c) {}",
  ".a:has(.b) > div {}",
  ".a:has(.b) SPAN {}",
  ".a:not(:has(.b)) > * {}",
  // Nesting
  ".a:has(.b) { > :first-child {} }",
  ".a:has(.b) { & > :first-child {} }",
  ".a:has(.b) { :first-child {} }",
  ".a:has(.b) { @media (width <= 600px) { > :first-child {} } }",
  ".a { &:has(.b) { > :first-child {} } }",
  // Wrappers
  ":is(.a:has(.b) > :first-child) {}",
  ":where(.a:has(.b) > :first-child) {}",
  ":not(.a:has(.b) > :first-child) {}",
  ":is(.a:has(.b)) > :first-child {}",
  ".x:is(.a:has(.b) > :first-child) {}",
  ".x:not(.a:has(.b) > :first-child) {}",
  ".a:has(.b) > :is(.c, *) {}",
  ".a:has(.b) > :is(.c > *) {}",
  ".a:has(.b) > :global(div) {}",
];

const accepted = [
  ".a:has(.b) {}",
  ".a:has(.b) > .c {}",
  ".a:has(.b) > [data-x] {}",
  ".a:has(.b) > #c {}",
  ".a:has(.b) > div.c {}",
  ".a:has(.b) > :is(.c, [data-x]) {}",
  ".a:has(.b) > :global([data-x]) {}",
  ".a:has(.b) > :local(.c) {}",
  ".root pre:has(> [data-copy]) > code {}",
  ".a > :not(:has(.b)) {}",
  ".a > :first-child {}",
  ":is(.a:has(.b) > .c) {}",
  ":not(.a:has(.b) > .c) {}",
  ":is(.a:has(.b) > :first-child) .c {}",
  ".a:has(.b) { color: red; > .c {} &:hover {} }",
  ".a { > :first-child {} }",
  "@keyframes k { 50% {} }",
];

describe("unboundedHasSelectors", () => {
  for (const css of rejected) {
    it(`rejects ${css}`, () => {
      assert.equal(unboundedHasSelectors(css).length, 1);
    });
  }
  for (const css of accepted) {
    it(`accepts ${css}`, () => {
      assert.deepEqual(unboundedHasSelectors(css), []);
    });
  }

  it("reports each selector of a list with its line", () => {
    assert.deepEqual(
      unboundedHasSelectors("\n.a:has(.b) > .c,\n.a:has(.b) > * {}"),
      [{ line: 2, selector: ".a:has(.b) > *" }],
    );
  });
});
