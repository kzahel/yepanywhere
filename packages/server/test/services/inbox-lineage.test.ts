import { expect, it, vi } from "vitest";
import {
  type InboxLineageReads,
  resolveInboxLineage,
  walkedLineageReads,
} from "../../src/services/inbox-lineage.js";

function sourceOf(creators: Record<string, string>) {
  return {
    createdSessionParents: vi.fn(
      (ids: readonly string[]) =>
        new Map(
          ids.flatMap((id) => (creators[id] ? [[id, creators[id]]] : [])),
        ),
    ),
    createdSessionCandidates: vi.fn((ids: readonly string[]) => {
      const children = new Map<string, string[]>();
      for (const [child, creator] of Object.entries(creators))
        if (ids.includes(creator))
          children.set(creator, [...(children.get(creator) ?? []), child]);
      return children;
    }),
  };
}
const everything = { has: () => true };

it("stops eight ancestors up and reads once per level, not per row", () => {
  // Two tier rows share one chain: leaf → s1 → s2 → … → s12.
  const creators: Record<string, string> = { leaf: "s1", twin: "s1" };
  for (let i = 1; i < 12; i++) creators[`s${i}`] = `s${i + 1}`;
  const reads = {
    creatorsOf: vi.fn((ids: readonly string[]) =>
      sourceOf(creators).createdSessionParents(ids),
    ),
    eligible: vi.fn((ids: readonly string[]) => new Set(ids)),
    childTotals: vi.fn(() => new Map([["s1", 5]])),
  } satisfies InboxLineageReads;
  const lineage = resolveInboxLineage(["leaf", "twin"], reads);
  expect(lineage.ancestorIds).toEqual(
    Array.from({ length: 8 }, (_, i) => `s${i + 1}`),
  );
  // The last listed ancestor still names its unlisted creator.
  expect(lineage.creators.get("s8")).toBe("s9");
  // Tier rows hold two of the five children.
  expect(lineage.hiddenChildCounts).toEqual({ s1: 3 });
  // Tier rows and eight ancestor levels.
  expect(reads.creatorsOf).toHaveBeenCalledTimes(9);
  expect(reads.eligible).toHaveBeenCalledTimes(8);
  expect(reads.childTotals).toHaveBeenCalledTimes(1);
});

it("counts only walked candidates whose creator is confirmed", () => {
  const source = sourceOf({ child: "parent" });
  source.createdSessionCandidates.mockReturnValue(
    new Map([["parent", ["child", "ambiguous", "child-in-tier"]]]),
  );
  expect(
    resolveInboxLineage(
      ["parent", "child-in-tier"],
      walkedLineageReads(source, everything),
    ).hiddenChildCounts,
  ).toEqual({ parent: 1 });
});
