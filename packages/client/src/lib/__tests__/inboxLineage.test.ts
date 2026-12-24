import { expect, it } from "vitest";
import type { InboxItem, InboxResponse } from "../../api/client";
import { INBOX_TIERS } from "../inboxTiers";
import {
  applyInboxCollectionSnapshot,
  applySessionCollectionIdRemapped,
  createEmptyClientSummaryState,
} from "../clientSummaryState";
import {
  selectInboxResponse,
  selectOlderSessionRecords,
} from "../clientSummaryQueries";

const item = (
  sessionId: string,
  overrides: Partial<InboxItem> = {},
): InboxItem => ({
  sessionId,
  projectId: "project-1",
  projectName: "Project",
  sessionTitle: sessionId,
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...overrides,
});
const inbox = (overrides: Partial<InboxResponse>): InboxResponse => ({
  needsAttention: [],
  active: [],
  recentActivity: [],
  unread8h: [],
  unread24h: [],
  ...overrides,
});
const incomplete = { complete: false } as InboxResponse["catalog"];
const withLineage = () =>
  applyInboxCollectionSnapshot(
    createEmptyClientSummaryState(),
    inbox({
      active: [item("child", { createdBySessionId: "parent" })],
      parents: { parent: item("parent", { createdBySessionId: "root" }) },
      hiddenChildCounts: { parent: 2 },
    }),
    100,
  );

it("keeps lineage beside the tiers and out of the shared session records", () => {
  const state = withLineage();
  const response = selectInboxResponse(state);
  expect(response.active[0]?.createdBySessionId).toBe("parent");
  expect(response.parents?.parent).toMatchObject({
    sessionId: "parent",
    createdBySessionId: "root",
  });
  expect(response.hiddenChildCounts).toEqual({ parent: 2 });
  // The sidebar lists every loaded record; an Inbox-only parent is not one.
  expect(selectOlderSessionRecords(state).map((record) => record.id)).toEqual([
    "child",
  ]);
});

it("drops lineage that a complete snapshot no longer reports", () => {
  const state = applyInboxCollectionSnapshot(
    withLineage(),
    inbox({ active: [item("child")] }),
    200,
  );
  const response = selectInboxResponse(state);
  expect(response).not.toHaveProperty("parents");
  expect(response).not.toHaveProperty("hiddenChildCounts");
});

it("keeps earlier lineage only for sessions an incomplete snapshot omits", () => {
  let state = applyInboxCollectionSnapshot(
    withLineage(),
    inbox({
      catalog: incomplete,
      active: [item("other", { createdBySessionId: "other-parent" })],
      parents: { "other-parent": item("other-parent") },
    }),
    200,
  );
  let response = selectInboxResponse(state);
  expect(Object.keys(response.parents ?? {})).toEqual([
    "other-parent",
    "parent",
  ]);
  expect(response.hiddenChildCounts).toEqual({ parent: 2 });

  // A reported row without a count has none, and a parent now in a tier
  // appears only there.
  state = applyInboxCollectionSnapshot(
    state,
    inbox({ catalog: incomplete, active: [item("parent")] }),
    300,
  );
  response = selectInboxResponse(state);
  expect(Object.keys(response.parents ?? {})).toEqual(["other-parent"]);
  expect(response).not.toHaveProperty("hiddenChildCounts");
});

it("drops a parent an incomplete snapshot stops listing for a reported child", () => {
  // Two children of one parent; the parent is then archived.
  let state = applyInboxCollectionSnapshot(
    createEmptyClientSummaryState(),
    inbox({
      active: [
        item("child", { createdBySessionId: "parent" }),
        item("unreported", { createdBySessionId: "parent" }),
      ],
      parents: {
        parent: item("parent", { createdBySessionId: "root" }),
        root: item("root"),
      },
      hiddenChildCounts: { parent: 2, root: 1 },
    }),
    100,
  );
  state = applyInboxCollectionSnapshot(
    state,
    inbox({
      catalog: incomplete,
      active: [item("child", { createdBySessionId: "parent" })],
    }),
    200,
  );
  const response = selectInboxResponse(state);
  expect(response.active.map((row) => row.sessionId)).toEqual([
    "child",
    "unreported",
  ]);
  // The reported child settles it for the sibling that was not reported too.
  expect(response).not.toHaveProperty("parents");
  expect(response).not.toHaveProperty("hiddenChildCounts");
});

/** An active creator, its active child and an unrelated active row. */
const withActiveParent = () =>
  applyInboxCollectionSnapshot(
    createEmptyClientSummaryState(),
    inbox({
      active: [
        item("parent"),
        item("child", { createdBySessionId: "parent" }),
        item("unreported"),
      ],
      hiddenChildCounts: { parent: 2 },
    }),
    100,
  );

it("moves a creator out of its tier when an incomplete snapshot lists it as idle", () => {
  const response = selectInboxResponse(
    applyInboxCollectionSnapshot(
      withActiveParent(),
      inbox({
        catalog: incomplete,
        active: [item("child", { createdBySessionId: "parent" })],
        parents: { parent: item("parent", { sessionTitle: "Idle now" }) },
        hiddenChildCounts: { parent: 1 },
      }),
      200,
    ),
  );
  expect(response.active.map((row) => row.sessionId)).toEqual([
    "child",
    "unreported",
  ]);
  expect(response.parents?.parent?.sessionTitle).toBe("Idle now");
  expect(response.hiddenChildCounts).toEqual({ parent: 1 });
});

it("drops a creator from its tier when an incomplete snapshot withholds it", () => {
  const response = selectInboxResponse(
    applyInboxCollectionSnapshot(
      withActiveParent(),
      // The archived creator is named by its child and listed nowhere.
      inbox({
        catalog: incomplete,
        active: [item("child", { createdBySessionId: "parent" })],
      }),
      200,
    ),
  );
  expect(response.active.map((row) => row.sessionId)).toEqual([
    "child",
    "unreported",
  ]);
  expect(response).not.toHaveProperty("parents");
  expect(response).not.toHaveProperty("hiddenChildCounts");
});

it("drops an archived creator that only a listed ancestor names", () => {
  const response = selectInboxResponse(
    applyInboxCollectionSnapshot(
      withActiveParent(),
      inbox({
        catalog: incomplete,
        active: [item("leaf", { createdBySessionId: "child" })],
        parents: { child: item("child", { createdBySessionId: "parent" }) },
      }),
      200,
    ),
  );
  expect(response.active.map((row) => row.sessionId)).toEqual([
    "leaf",
    "unreported",
  ]);
  expect(Object.keys(response.parents ?? {})).toEqual(["child"]);
});

it("settles a remapped creator under its current id", () => {
  const remapped = applySessionCollectionIdRemapped(withActiveParent(), {
    type: "session-id-remapped",
    oldSessionId: "parent",
    newSessionId: "parent-new",
    projectId: "project-1" as never,
    processId: "process-1",
    provider: "claude",
    timestamp: "2026-12-01T00:00:00.000Z",
  });
  const response = selectInboxResponse(
    applyInboxCollectionSnapshot(
      remapped,
      inbox({
        catalog: incomplete,
        active: [item("child", { createdBySessionId: "parent" })],
      }),
      200,
    ),
  );
  expect(response.active.map((row) => row.sessionId)).toEqual([
    "child",
    "unreported",
  ]);
});

it("caps only the ancestors kept for unreported rows", () => {
  // 100 rows, each below its own chain of three ancestors.
  const parentRows: Record<string, InboxItem> = {};
  const earlier = inbox({ parents: parentRows });
  INBOX_TIERS.forEach((tier, t) => {
    earlier[tier] = Array.from({ length: 20 }, (_, i) =>
      item(`row-${t}-${i}`, { createdBySessionId: `old-${t}-${i}-0` }),
    );
    for (let i = 0; i < 20; i++)
      for (let hop = 0; hop < 3; hop++) {
        const id = `old-${t}-${i}-${hop}`;
        parentRows[id] = item(id, {
          createdBySessionId: `old-${t}-${i}-${hop + 1}`,
        });
      }
  });
  earlier.hiddenChildCounts = Object.fromEntries(
    Object.keys(parentRows).map((id) => [id, 1]),
  );
  const fresh = Array.from({ length: 250 }, (_, i) => `fresh-${i}`);
  const state = applyInboxCollectionSnapshot(
    applyInboxCollectionSnapshot(createEmptyClientSummaryState(), earlier, 100),
    inbox({
      catalog: incomplete,
      parents: Object.fromEntries(fresh.map((id) => [id, item(id)])),
      hiddenChildCounts: Object.fromEntries(fresh.map((id) => [id, 1])),
    }),
    200,
  );
  const response = selectInboxResponse(state);
  const parents = Object.keys(response.parents ?? {});
  expect(parents.filter((id) => id.startsWith("fresh-"))).toEqual(fresh);
  expect(parents.filter((id) => id.startsWith("old-"))).toHaveLength(200);
  expect(
    Object.keys(response.hiddenChildCounts ?? {}).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    ),
  ).toEqual(parents.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
});

it("prunes child counts for creators the view does not hold", () => {
  const state = applyInboxCollectionSnapshot(
    withLineage(),
    inbox({
      catalog: incomplete,
      active: Array.from({ length: 20 }, (_, i) => item(`new-${i}`)),
      hiddenChildCounts: { "new-0": 1, absent: 4 },
    }),
    200,
  );
  // Twenty fresh rows push the earlier child, and so its parent, out.
  const response = selectInboxResponse(state);
  expect(response).not.toHaveProperty("parents");
  expect(response.hiddenChildCounts).toEqual({ "new-0": 1 });
});

it("follows a parent whose session id is remapped", () => {
  const response = selectInboxResponse(
    applySessionCollectionIdRemapped(withLineage(), {
      type: "session-id-remapped",
      oldSessionId: "parent",
      newSessionId: "parent-new",
      projectId: "project-1" as never,
      processId: "process-1",
      provider: "claude",
      timestamp: "2026-12-01T00:00:00.000Z",
    }),
  );
  expect(response.active[0]?.createdBySessionId).toBe("parent-new");
  expect(Object.keys(response.parents ?? {})).toEqual(["parent-new"]);
  expect(response.parents?.["parent-new"]?.sessionId).toBe("parent-new");
  expect(response.hiddenChildCounts).toEqual({ "parent-new": 2 });
});
