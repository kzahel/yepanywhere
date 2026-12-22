import { describe, expect, it } from "vitest";
import {
  flatInboxSections,
  groupInboxSections,
  type InboxHierarchyItem,
  type InboxTreeSections,
  MAX_INBOX_TREE_DEPTH,
} from "../inboxHierarchy";
import type { InboxSection } from "../inboxSections";

type Sections = Partial<Record<InboxSection, InboxHierarchyItem[]>>;

const row = (
  sessionId: string,
  createdBySessionId?: string,
  extra: Partial<InboxHierarchyItem> = {},
): InboxHierarchyItem => ({ sessionId, createdBySessionId, ...extra });

const all = (sections: Sections) => ({
  needsAttention: [],
  active: [],
  background: [],
  recentActivity: [],
  unread8h: [],
  unread24h: [],
  ...sections,
});

const group = (
  sections: Sections,
  parents: InboxHierarchyItem[] = [],
  hiddenChildCounts: Record<string, number> = {},
) =>
  groupInboxSections({
    sections: all(sections),
    parents: Object.fromEntries(parents.map((item) => [item.sessionId, item])),
    hiddenChildCounts,
  });

/** Non-empty sections as `root[child,child]`. */
const shape = (sections: InboxTreeSections<InboxHierarchyItem>) =>
  Object.fromEntries(
    Object.entries(sections)
      .filter(([, groups]) => groups.length > 0)
      .map(([section, groups]) => [
        section,
        groups.map(({ root, children }) =>
          children.length > 0
            ? `${root.sessionId}[${children.map(({ item }) => item.sessionId)}]`
            : root.sessionId,
        ),
      ]),
  );

describe("groupInboxSections", () => {
  it("leaves unrelated rows alone, in order", () => {
    const sections = { active: [row("b"), row("a")], unread8h: [row("c")] };
    const expected = { active: ["b", "a"], unread8h: ["c"] };
    expect(shape(group(sections))).toEqual(expected);
    expect(shape(flatInboxSections(all(sections)))).toEqual(expected);
  });

  it("puts a tree in its most urgent member's section, at that member's place", () => {
    const result = group({
      needsAttention: [row("x"), row("ask", "mid"), row("y")],
      active: [row("mid", "boss")],
      background: [row("boss")],
    });
    expect(shape(result)).toEqual({
      needsAttention: ["x", "boss[ask,mid]", "y"],
    });
    expect(result.needsAttention[1]).toMatchObject({
      section: "needsAttention",
      rootSection: "background",
      rootState: "background",
    });
  });

  it.each(["needsAttention", "active", "background"] as const)(
    "promotes an idle parent for a child in %s",
    (section) => {
      const result = group({ [section]: [row("child", "boss")] }, [
        row("boss"),
      ]);
      expect(shape(result)).toEqual({ [section]: ["boss[child]"] });
      expect(result[section][0]).toMatchObject({
        rootSection: null,
        rootState: null,
      });
    },
  );

  it.each([
    ["needsAttention", { pendingInputType: "user-question" }],
    ["active", { activity: "in-turn" }],
    ["active", { activity: "in-turn", providerPhase: { phase: "waiting" } }],
    [
      "background",
      { activity: "in-turn", providerPhase: { phase: "background" } },
    ],
    [null, { activity: "in-turn", activityInferredFromInboxTier: true }],
    [null, { activity: "idle" }],
  ] satisfies Array<[InboxSection | null, Partial<InboxHierarchyItem>]>)(
    "reads %s from an unlisted root's own fields %o, without moving its tree",
    (rootState, extra) => {
      const result = group({ background: [row("child", "boss")] }, [
        row("boss", undefined, extra),
      ]);
      expect(shape(result)).toEqual({ background: ["boss[child]"] });
      expect(result.background[0]).toMatchObject({
        rootSection: null,
        rootState,
      });
    },
  );

  it.each(["background", "recentActivity", "unread24h"] as const)(
    "promotes a %s parent into an active child's section, and nowhere else",
    (section) => {
      const result = group({
        active: [row("child", "boss")],
        [section]: [row("boss")],
      });
      expect(shape(result)).toEqual({ active: ["boss[child]"] });
      expect(result.active[0]).toMatchObject({
        rootSection: section,
        rootState: section,
      });
    },
  );

  it("nests finished children after live ones and keeps their own rows", () => {
    const result = group(
      {
        active: [row("boss"), row("busy", "boss")],
        recentActivity: [row("done", "boss"), row("other")],
        unread8h: [row("old", "done")],
      },
      [],
    );
    expect(shape(result)).toEqual({
      active: ["boss[busy,done,old]"],
      recentActivity: ["done", "other"],
      unread8h: ["old"],
    });
  });

  it("nests finished work without duplicates when nothing in the tree is live", () => {
    const result = group({
      recentActivity: [row("child", "boss")],
      unread8h: [row("boss")],
      unread24h: [row("old", "boss")],
    });
    expect(shape(result)).toEqual({ recentActivity: ["boss[child,old]"] });
  });

  it("does not pull in an idle parent for finished children alone", () => {
    expect(
      shape(
        group(
          {
            recentActivity: [row("one", "boss"), row("two", "boss")],
            unread8h: [row("leaf", "gap")],
          },
          [row("boss"), row("gap", "one")],
        ),
      ),
    ).toEqual({ recentActivity: ["one[leaf]", "two"] });
  });

  it("counts children by what they are doing", () => {
    const phase = (name: "generating" | "waiting" | "background") => ({
      providerPhase: { phase: name },
    });
    const result = group({
      needsAttention: [row("ask", "boss")],
      active: [
        row("boss"),
        row("gen", "boss", phase("generating")),
        row("plain", "boss"),
        row("wait", "boss", phase("waiting")),
        row("queue", "boss", { activityInferredFromInboxTier: true }),
      ],
      background: [row("bg", "boss", phase("background"))],
      recentActivity: [row("recent", "boss")],
      unread24h: [row("unread", "boss")],
    });
    expect(result.needsAttention[0]?.childCounts).toEqual({
      attention: 1,
      generating: 2,
      waiting: 1,
      queued: 1,
      background: 1,
      recent: 1,
      unread: 1,
    });
  });

  it("sums children Inbox does not list across the whole tree, never as rows", () => {
    const result = group(
      { active: [row("leaf", "mid"), row("solo")] },
      [row("boss"), row("mid", "boss")],
      // `mid` is one of boss's four; it has no row of its own.
      { boss: 4, mid: 2, leaf: 1, solo: 5 },
    );
    expect(shape(result)).toEqual({ active: ["boss[leaf]", "solo"] });
    expect(result.active.map((tree) => tree.hiddenChildCount)).toEqual([7, 5]);
  });

  it("makes a child its own card when its creator is absent or itself", () => {
    expect(
      shape(group({ active: [row("self", "self"), row("orphan", "gone")] })),
    ).toEqual({ active: ["self", "orphan"] });
    // A creator whose children were all filtered out is not shown.
    expect(shape(group({}, [row("boss")], { boss: 3 }))).toEqual({});
  });

  it("cuts creation cycles at the same session whatever the order", () => {
    const rows = [
      row("c", "b"),
      row("b", "a"),
      row("a", "c"),
      row("tail", "c"),
    ];
    expect(shape(group({ active: rows }))).toEqual({ active: ["a[c,b,tail]"] });
    expect(shape(group({ active: [...rows].reverse() }))).toEqual({
      active: ["a[tail,b,c]"],
    });
    // The idle member heads the tree, so its creator no longer hides it.
    const idle = group({ active: [row("b", "a")] }, [row("a", "b")], { b: 1 });
    expect(shape(idle)).toEqual({ active: ["a[b]"] });
    expect(idle.active[0]?.hiddenChildCount).toBe(0);
  });

  it("continues a chain past the depth limit as another tree, losing no row", () => {
    const rows = Array.from({ length: 5_000 }, (_, index) =>
      row(`s${index}`, index > 0 ? `s${index - 1}` : undefined),
    );
    const { active } = group({ active: [...rows].reverse() });
    const size = MAX_INBOX_TREE_DEPTH + 1;
    expect(active).toHaveLength(Math.ceil(rows.length / size));
    const shown = active.flatMap((tree) => [
      tree.root.sessionId,
      ...tree.children.map((child) => child.item.sessionId),
    ]);
    expect(new Set(shown).size).toBe(rows.length);
    expect(shown).toHaveLength(rows.length);
  });
});
