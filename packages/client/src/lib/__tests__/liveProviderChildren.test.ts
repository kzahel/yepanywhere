import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import { describe, expect, it, vi } from "vitest";
import { createSessionApi } from "../../api/sessionClient";
import { mergeSessionMetadataRefresh } from "../sessionDetail/sessionMetadataRefresh";
import type { SessionMetadata } from "../../types";
import type { GlobalSessionItem } from "../../api/globalSessionItem";
import {
  applyGlobalSessionsCollectionSnapshot,
  applySessionCollectionUpdated,
  createEmptyClientSummaryState,
} from "../clientSummaryState";
import {
  childReport,
  newestProviderChildren,
  providerChildrenAfterPhase,
} from "../liveProviderChildren";
import { receivedAt } from "../receivedAt";
import { sessionCollectionRecordToGlobalSessionItem } from "../sessionCollectionRecords";

const child = (
  status?: ProviderChildSessionSummary["status"],
): ProviderChildSessionSummary => ({
  id: "a1",
  parentSessionId: "parent",
  title: "Reviewer",
  updatedAt: "2026-12-23T12:00:00.000Z",
  ...(status ? { status } : {}),
});

describe("newestProviderChildren", () => {
  const process = { providerChildren: [child("running")] };
  const row = (observedAt?: number, children = [child("completed")]) => ({
    providerChildren: children,
    providerChildrenObservedAt: observedAt,
  });

  it("takes whichever of the row and the process list was read last", () => {
    const status = (...args: Parameters<typeof newestProviderChildren>) =>
      newestProviderChildren(...args)?.[0]?.status;
    expect(status(row(20), process, 10)).toBe("completed");
    expect(status(row(10), process, 20)).toBe("running");
    expect(status(row(), process, 20)).toBe("running");
    expect(status(row(20), undefined, 10)).toBe("completed");
    expect(status(undefined, process, 10)).toBe("running");
  });

  it("dates a row's children by the read that carried them", () => {
    const listed = {
      id: "parent",
      projectId: "p",
      projectName: "p",
      provider: "claude",
      title: "Parent",
      fullTitle: null,
      createdAt: "2026-12-23T11:00:00.000Z",
      updatedAt: "2026-12-23T12:00:00.000Z",
      messageCount: 1,
      ownership: { owner: "none" },
    } as GlobalSessionItem;
    const apply = (
      state: ReturnType<typeof createEmptyClientSummaryState>,
      session: GlobalSessionItem,
      observedAt: number,
    ) =>
      applyGlobalSessionsCollectionSnapshot(
        state,
        {
          query: { scope: "global-sessions" },
          sessions: [session],
          hasMore: false,
        },
        observedAt,
      );
    const status = (state: ReturnType<typeof createEmptyClientSummaryState>) =>
      newestProviderChildren(
        sessionCollectionRecordToGlobalSessionItem(
          state.sessions.entities.get("parent")!,
        )!,
        process,
        20,
      )?.[0]?.status;

    let state = apply(
      createEmptyClientSummaryState(),
      { ...listed, providerChildren: [child("completed")] },
      10,
    );
    // Later news about the session that says nothing about its children.
    state = applySessionCollectionUpdated(
      state,
      {
        type: "session-updated",
        sessionId: "parent",
        projectId: "p" as never,
        messageCount: 2,
        timestamp: "2026-12-23T12:00:01.000Z",
      },
      30,
    );
    expect(status(state)).toBe("running");
    state = apply(
      state,
      { ...listed, providerChildren: [child("completed")] },
      40,
    );
    expect(status(state)).toBe("completed");
    // An older read that arrives last does not win.
    state = apply(
      state,
      { ...listed, providerChildren: [child("failed")] },
      25,
    );
    expect(status(state)).toBe("completed");
  });

  it("lets an empty list win when it is the later one, and an absent one never", () => {
    expect(newestProviderChildren(row(20, []), process, 10)).toEqual([]);
    expect(
      newestProviderChildren(row(10), { providerChildren: [] }, 20),
    ).toEqual([]);
    expect(
      newestProviderChildren(row(20), { providerChildren: [] }, 10),
    ).toHaveLength(1);
    expect(newestProviderChildren(row(10), {}, 20)).toHaveLength(1);
    expect(newestProviderChildren({}, process, 10)).toHaveLength(1);
    expect(newestProviderChildren(undefined, undefined, 1)).toBeUndefined();
  });
});

describe("childReport", () => {
  const completed = [{ id: "a1", status: "completed" }];

  it("updates a row that no window keeps current, but not a newer one", () => {
    const status = (at: number) =>
      newestProviderChildren(
        {
          providerChildren: [child("running")],
          providerChildrenObservedAt: 20,
        },
        {
          providerChildren: [child("completed")],
          childReport: childReport(completed, at),
        },
        10,
      )?.[0]?.status;
    expect(status(30)).toBe("completed");
    expect(status(15)).toBe("running");
  });

  it("is only taken as complete when it can be read as a whole", () => {
    expect(childReport(completed, 1)?.states).toEqual(completed);
    expect(childReport([], 1)?.states).toEqual([]);
    const many = Array.from({ length: 33 }, (_, index) => ({
      id: `a${index}`,
      status: "running",
    }));
    for (const states of [
      undefined,
      "a1",
      many,
      [...completed, { id: "a2", status: "paused" }],
    ])
      expect(childReport(states, 1)).toBeUndefined();
  });
});

describe("providerChildrenAfterPhase", () => {
  const work = (id: string) => ({
    id,
    kind: "subagent" as const,
    label: id,
    source: "claude:task_started",
  });
  const children = [
    { ...child("running"), id: "a1" },
    { ...child("running"), id: "a2" },
    { ...child("failed"), id: "a3" },
  ];
  const statuses = (...args: Parameters<typeof providerChildrenAfterPhase>) =>
    providerChildrenAfterPhase(...args).map(({ status }) => status);

  it("drops running when an uncut list of held work does not name the child", () => {
    expect(
      statuses(children, { phase: "background", work: [work("a2")] }),
    ).toEqual([undefined, "running", "failed"]);
  });

  it("leaves the list alone when the event cannot show an end", () => {
    // A provider that records work without retaining the session reports no
    // phase while its children still run.
    expect(providerChildrenAfterPhase(children, null)).toBe(children);
    for (const phase of [
      { phase: "generating" },
      { phase: "waiting", work: [work("a2")] },
      { phase: "background" },
      { phase: "background", work: [work("a2")], workCount: 5 },
    ] as const)
      expect(providerChildrenAfterPhase(children, { ...phase } as never)).toBe(
        children,
      );
  });
});

describe("mergeSessionMetadataRefresh", () => {
  it("applies a refresh that only moves a child's status", () => {
    const previous = {
      providerChildren: [child("running")],
    } as SessionMetadata;
    const failed = [child("failed")];
    expect(
      mergeSessionMetadataRefresh(previous, { providerChildren: failed })
        ?.providerChildren,
    ).toBe(failed);
    const stopped = [{ ...child(), settled: true as const }];
    expect(
      mergeSessionMetadataRefresh(previous, { providerChildren: stopped })
        ?.providerChildren,
    ).toBe(stopped);
  });

  it("takes an unchanged child list, which is newer for having been read", async () => {
    const response = () =>
      Promise.resolve({ session: { providerChildren: [child("running")] } });
    const api = createSessionApi(response as never);
    const clock = vi.spyOn(Date, "now");
    try {
      clock.mockReturnValue(1_000);
      const { session } = await api.getSession("p", "parent");
      clock.mockReturnValue(2_000);
      const read = await api.getSessionMetadata("p", "parent");
      const merged = mergeSessionMetadataRefresh(session, read.session);
      expect(receivedAt(session.providerChildren!)).toBe(1_000);
      expect(merged?.providerChildren).toEqual(session.providerChildren);
      expect(receivedAt(merged!.providerChildren!)).toBe(2_000);
      expect(mergeSessionMetadataRefresh(merged, {})).toBe(merged);
    } finally {
      clock.mockRestore();
    }
  });
});
