import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import { mergeSessionMetadataRefresh } from "../sessionDetail/sessionMetadataRefresh";
import type { SessionMetadata } from "../../types";
import type { GlobalSessionItem } from "../../api/client";
import {
  applyGlobalSessionsCollectionSnapshot,
  applySessionCollectionUpdated,
  createEmptyClientSummaryState,
} from "../clientSummaryState";
import { newestProviderChildren } from "../liveProviderChildren";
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

  it("keeps known children when the newer source lists none", () => {
    expect(newestProviderChildren(row(20, []), process, 10)).toHaveLength(1);
    expect(
      newestProviderChildren(row(10), { providerChildren: [] }, 20),
    ).toHaveLength(1);
    expect(newestProviderChildren(undefined, undefined, 1)).toBeUndefined();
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
    expect(
      mergeSessionMetadataRefresh(previous, {
        providerChildren: [child("running")],
      }),
    ).toBe(previous);
  });
});
