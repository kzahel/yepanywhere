import { expect, it } from "vitest";
import type { InboxItem, InboxResponse } from "../../api/client";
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
