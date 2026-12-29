import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { useSidebarSessionOrder } from "../useSidebarSessionOrder";
import {
  getSessionInteractionStore,
  recordSessionInteraction,
} from "../../lib/sessionInteractionOrder";
import {
  createClientSummaryHostSourceKey,
  reportGlobalSessionsCollectionSnapshot,
  setCurrentClientSummarySourceKey,
  useCategorizedSessionRecords,
  useSessionRecordsById,
} from "../../lib/clientSummaryStore";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import type { SessionCollectionRecord } from "../../lib/clientSummaryCollections";

afterEach(() => {
  cleanup();
  localStorage.clear();
  invalidateLocalStorageValues();
});

describe("sidebar user chronology", () => {
  it("retains user recency across remounts and isolates sources", () => {
    const first = createClientSummaryHostSourceKey("order-first");
    const other = createClientSummaryHostSourceKey("order-other");
    setCurrentClientSummarySourceKey(first);
    const old = new Date(Date.now() - 3 * 86400000).toISOString();
    const rows: SessionCollectionRecord[] = [
      {
        id: "old",
        createdAt: old,
        updatedAt: new Date().toISOString(),
        observedAt: 0,
      },
      { id: "new", createdAt: new Date().toISOString(), observedAt: 0 },
    ];
    const mounted = renderHook(() => useSidebarSessionOrder(rows, []));
    expect(mounted.result.current.recent.map((row) => row.id)).toEqual(["new"]);
    expect(mounted.result.current.older.map((row) => row.id)).toEqual(["old"]);
    act(() => recordSessionInteraction(first, "old"));
    expect(mounted.result.current.recent.map((row) => row.id)).toEqual([
      "old",
      "new",
    ]);
    mounted.unmount();
    invalidateLocalStorageValues();
    const remounted = renderHook(() => useSidebarSessionOrder(rows, []));
    expect(remounted.result.current.recent.map((row) => row.id)).toEqual([
      "old",
      "new",
    ]);
    act(() => setCurrentClientSummarySourceKey(other));
    expect(remounted.result.current.recent.map((row) => row.id)).toEqual([
      "new",
    ]);
    act(() => recordSessionInteraction(first, "new"));
    expect(remounted.result.current.older.map((row) => row.id)).toEqual([
      "old",
    ]);
  });

  it("places a session the reader answered on another device", () => {
    // Nothing stored here: this browser has never opened either session, the
    // position a second device would otherwise have kept to itself.
    setCurrentClientSummarySourceKey(
      createClientSummaryHostSourceKey("fresh-browser"),
    );
    const old = new Date(Date.now() - 3 * 86400000).toISOString();
    const rows: SessionCollectionRecord[] = [
      {
        id: "answered-elsewhere",
        createdAt: old,
        lastHumanTurnAt: new Date(Date.now() - 60000).toISOString(),
        updatedAt: new Date().toISOString(),
        observedAt: 0,
      },
      { id: "untouched", createdAt: old, observedAt: 0 },
    ];
    const { result } = renderHook(() => useSidebarSessionOrder(rows, []));
    expect(result.current.recent.map((row) => row.id)).toEqual([
      "answered-elsewhere",
    ]);
    expect(result.current.older.map((row) => row.id)).toEqual(["untouched"]);
  });

  it("keeps a local send ahead of an older turn from elsewhere", () => {
    const source = createClientSummaryHostSourceKey("local-send");
    setCurrentClientSummarySourceKey(source);
    const rows: SessionCollectionRecord[] = [
      {
        id: "answered-elsewhere",
        createdAt: new Date(Date.now() - 86400000).toISOString(),
        lastHumanTurnAt: new Date(Date.now() - 60000).toISOString(),
        observedAt: 0,
      },
      {
        id: "sent-here",
        createdAt: new Date(Date.now() - 86400000).toISOString(),
        observedAt: 0,
      },
    ];
    const { result } = renderHook(() => useSidebarSessionOrder(rows, []));
    act(() => recordSessionInteraction(source, "sent-here"));
    expect(result.current.recent.map((row) => row.id)).toEqual([
      "sent-here",
      "answered-elsewhere",
    ]);
  });

  it("forgets visits recorded before only submissions counted", () => {
    const source = createClientSummaryHostSourceKey("pre-submission-visits");
    const legacyKey = `yep-sidebar-interactions:${encodeURIComponent(source)}`;
    localStorage.setItem(legacyKey, JSON.stringify([["visited", Date.now()]]));
    setCurrentClientSummarySourceKey(source);
    const old = new Date(Date.now() - 3 * 86400000).toISOString();
    const rows: SessionCollectionRecord[] = [
      { id: "visited", createdAt: old, isStarred: true, observedAt: 0 },
      {
        id: "answered",
        createdAt: old,
        lastHumanTurnAt: new Date(Date.now() - 60000).toISOString(),
        isStarred: true,
        observedAt: 0,
      },
    ];
    const { result } = renderHook(() => useSidebarSessionOrder(rows, rows));
    expect(result.current.starred.map((row) => row.id)).toEqual([
      "answered",
      "visited",
    ]);
    expect(localStorage.getItem(legacyKey)).toBeNull();
  });

  it("ignores malformed stored history and bounds retained interactions", () => {
    const source = "bounded-order";
    localStorage.setItem(`yep-sidebar-submissions:${source}`, '{"bad":true}');
    expect(getSessionInteractionStore(source).read()).toBe("[]");
    for (let index = 0; index < 1002; index++) {
      recordSessionInteraction(source, `session-${index}`, 1000);
    }
    const saved = JSON.parse(getSessionInteractionStore(source).read());
    expect(saved).toHaveLength(1000);
    expect(saved[0][0]).toBe("session-1001");
    expect(saved.at(-1)[0]).toBe("session-2");
  });
});

describe("sidebar named sections", () => {
  it("files each session once: starred, category, API client, creator, then by time", () => {
    setCurrentClientSummarySourceKey(
      createClientSummaryHostSourceKey("named-sections"),
    );
    const now = new Date().toISOString();
    const old = new Date(Date.now() - 3 * 86400000).toISOString();
    const row = (
      id: string,
      fields: Partial<SessionCollectionRecord> = {},
    ): SessionCollectionRecord => ({
      id,
      createdAt: now,
      observedAt: 0,
      ...fields,
    });
    const starredFiled = row("starred-filed", {
      isStarred: true,
      sidebarCategory: "Paper",
    });
    const records = [
      starredFiled,
      row("paper", { sidebarCategory: "Paper", createdByUser: "bob" }),
      row("bob-new", { createdByUser: "bob" }),
      row("bob-old", { createdByUser: "bob", createdAt: old }),
      row("alice", { createdByUser: "alice" }),
      row("mine"),
      row("archived", { sidebarCategory: "Paper", isArchived: true }),
      row("harness-run", { apiClient: "learn-harness" }),
      row("harness-bob", { apiClient: "learn-harness", createdByUser: "bob" }),
      row("harness-filed", {
        apiClient: "learn-harness",
        sidebarCategory: "pii",
      }),
    ];
    // Named-section sessions beyond the recent page arrive through the
    // categorized feed: a category's, and a limited user's.
    const categorized = [
      row("pii-old", { sidebarCategory: "pii", createdAt: old }),
      row("carol-old", { createdByUser: "carol", createdAt: old }),
    ];

    const grouped = renderHook(() =>
      useSidebarSessionOrder(records, [starredFiled], categorized, true),
    ).result.current;
    const names = (groups: typeof grouped.categories) =>
      groups.map(({ name, rows }) => [name, rows.map(({ id }) => id)]);
    expect(grouped.starred.map(({ id }) => id)).toEqual(["starred-filed"]);
    expect(names(grouped.categories)).toEqual([
      ["Paper", ["paper"]],
      ["pii", ["harness-filed", "pii-old"]],
    ]);
    expect(
      grouped.apiClients.map(({ name, rows }) => [
        name,
        rows.map(({ id }) => id).sort(),
      ]),
    ).toEqual([["learn-harness", ["harness-bob", "harness-run"]]]);
    expect(names(grouped.creators)).toEqual([
      ["alice", ["alice"]],
      ["bob", ["bob-new", "bob-old"]],
      ["carol", ["carol-old"]],
    ]);
    expect(grouped.recent.map(({ id }) => id)).toEqual(["mine"]);
    expect(grouped.older).toEqual([]);

    // Without creator grouping, limited users' sessions stay in time order.
    const ungrouped = renderHook(() =>
      useSidebarSessionOrder(records, [starredFiled], categorized, false),
    ).result.current;
    expect(ungrouped.creators).toEqual([]);
    // API-client sessions stay grouped either way.
    expect(ungrouped.apiClients.map(({ name }) => name)).toEqual([
      "learn-harness",
    ]);
    expect(ungrouped.recent.map(({ id }) => id).sort()).toEqual([
      "alice",
      "bob-new",
      "mine",
    ]);
    // A feed-only session waits for the recent pages to reach it.
    expect(ungrouped.older.map(({ id }) => id)).toEqual(["bob-old"]);
  });

  it("files a boss above Starred, with all its sessions inside", () => {
    const rows: SessionCollectionRecord[] = [
      { id: "boss", isStarred: true, sidebarCategory: "Work", observedAt: 0 },
      { id: "worker", isStarred: true, observedAt: 0 },
      { id: "filed", sidebarCategory: "Work", observedAt: 0 },
      // Its boss is past the age limit, which the roster does not go by.
      { id: "left", sidebarCategory: "Work", observedAt: 0 },
    ];
    const starred = rows.filter(({ isStarred }) => isStarred);
    // Added long ago, and in none of the sidebar's own lists.
    const old: SessionCollectionRecord = {
      id: "old-member",
      projectBossRole: "member",
      isArchived: true,
      observedAt: 0,
    };
    // This boss is older than every loaded page of sessions.
    const distant = { id: "old-boss", sidebarCategory: "Work", observedAt: 0 };
    const aged = { id: "aged", isArchived: true, observedAt: 0 };
    const { result } = renderHook(() =>
      useSidebarSessionOrder(
        rows,
        starred,
        [distant, aged],
        false,
        new Map([
          ["boss", "boss"],
          ["old-boss", "old-boss"],
          ["aged", "aged"],
          ["worker", "boss"],
          ["filed", "boss"],
          ["old-member", "boss"],
          ["left", "aged"],
        ]),
        [...rows, distant, aged, old],
      ),
    );
    expect(result.current.bosses.map((row) => row.id)).toEqual([
      "aged",
      "boss",
      "old-boss",
    ]);
    expect(result.current.starred.map((row) => row.id)).toEqual(["worker"]);
    expect(
      result.current.bossMembers.map(({ name, rows }) => [
        name,
        rows.map(({ id }) => id),
      ]),
    ).toEqual([
      ["aged", ["left"]],
      ["boss", ["filed", "old-member", "worker"]],
    ]);
    expect(result.current.categories).toEqual([]);
  });
});

it("files bosses in place, with their sessions still inside, when asked", () => {
  const at = new Date().toISOString();
  const row = (id: string, extra: Partial<SessionCollectionRecord> = {}) =>
    ({ id, observedAt: 0, createdAt: at, ...extra }) as SessionCollectionRecord;
  const boss = row("boss");
  const old = row("old-boss", {
    createdAt: "2020-01-01T00:00:00Z",
    isArchived: true,
  });
  const starred = row("star-boss", { isStarred: true });
  const worker = row("worker");
  const bossOf = new Map([
    ["boss", "boss"],
    ["old-boss", "old-boss"],
    ["star-boss", "star-boss"],
    ["worker", "boss"],
  ]);
  const { result } = renderHook(() =>
    useSidebarSessionOrder(
      [boss, worker, starred],
      // Its page of starred sessions has not loaded.
      [],
      [],
      false,
      bossOf,
      [boss, old, starred, worker],
      true,
    ),
  );
  const ids = (rows: readonly { id: string }[]) => rows.map(({ id }) => id);
  expect(result.current.bosses).toEqual([]);
  expect(ids(result.current.recent)).toEqual(["boss"]);
  expect(ids(result.current.older)).toEqual(["old-boss"]);
  expect(ids(result.current.starred)).toEqual(["star-boss"]);
  expect(result.current.bossMembers).toEqual([
    { name: "boss", rows: [worker] },
  ]);
});

it("keeps a boss from the categorized feed, however old it is", () => {
  const source = createClientSummaryHostSourceKey("order-old-boss");
  setCurrentClientSummarySourceKey(source);
  const query = { scope: "global-sessions" as const, categorized: true };
  const old = "2026-01-01T00:00:00Z";
  reportGlobalSessionsCollectionSnapshot(source, {
    query,
    sessions: [
      {
        id: "old-boss",
        projectId: "p",
        projectName: "p",
        title: "Old boss",
        createdAt: old,
        updatedAt: old,
        provider: "claude",
        messageCount: 1,
        projectBossRole: "boss",
      } as never,
    ],
    hasMore: false,
  });
  const bossIds = new Map([["old-boss", "old-boss"]]);
  const { result } = renderHook(() =>
    useSidebarSessionOrder(
      [],
      [],
      useCategorizedSessionRecords(query),
      true,
      bossIds,
      useSessionRecordsById(bossIds),
    ),
  );
  expect(result.current.bosses.map(({ id }) => id)).toEqual(["old-boss"]);
});
