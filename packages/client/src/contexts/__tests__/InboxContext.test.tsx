import {
  act,
  cleanup,
  fireEvent,
  render,
  waitFor,
} from "@testing-library/react";
import { SESSION_LABELS_CAPABILITY } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VersionInfo } from "../../api/serverMetadataClient";
import {
  ensureClientQuery,
  resetClientQueryControllerForTests,
} from "../../lib/clientQueryController";
import { selectInboxResponse } from "../../lib/clientSummaryQueries";
import {
  type ClientSummarySourceKey,
  createClientSummaryHostSourceKey,
  getClientSummarySnapshotForSource,
  getCurrentClientSummarySourceKey,
  resetClientSummaryStoreForTests,
  setCurrentClientSummarySourceKey,
} from "../../lib/clientSummaryStore";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import {
  applyVersionSnapshot,
  resetVersionQueryForTests,
  VERSION_QUERY_KEY,
} from "../../lib/versionQuery";
import { useInboxTreeExpansion } from "../../hooks/useInboxTreeExpansion";
import { groupInboxSections } from "../../lib/inboxHierarchy";
import { splitInboxSections } from "../../lib/inboxSections";
import {
  InboxProvider,
  type InboxResponse,
  useInboxContext,
} from "../InboxContext";

const { activityBus, mockGetInbox, remoteState } = vi.hoisted(() => {
  const handlers = new Map<string, Set<(data?: unknown) => void>>();
  return {
    mockGetInbox: vi.fn<() => Promise<InboxResponse>>(),
    remoteState: {
      connection: null as { connection: object | null } | null,
    },
    activityBus: {
      on: vi.fn((event: string, handler: (data?: unknown) => void) => {
        let set = handlers.get(event);
        if (!set) {
          set = new Set();
          handlers.set(event, set);
        }
        set.add(handler);
        return () => handlers.get(event)?.delete(handler);
      }),
      emit(event: string, data?: unknown) {
        for (const handler of handlers.get(event) ?? []) {
          handler(data);
        }
      },
      reset() {
        handlers.clear();
      },
    },
  };
});

vi.mock("../../api/client", () => ({
  api: {
    getInbox: mockGetInbox,
  },
}));

vi.mock("../../lib/activityBus", () => ({
  activityBus: {
    on: activityBus.on,
    onSource: (
      _sourceKey: string,
      event: string,
      handler: (data?: unknown) => void,
    ) => activityBus.on(event, handler),
    retainSourceStream: vi.fn(() => () => {}),
  },
}));

vi.mock("../../lib/connection", () => ({
  isRemoteClient: () => true,
}));

vi.mock("../RemoteConnectionContext", () => ({
  useOptionalRemoteConnection: () => remoteState.connection,
}));

function InboxConsumer() {
  const {
    active,
    error,
    loading,
    needsAttention,
    recentActivity,
    refresh,
    totalItems,
  } = useInboxContext();
  return (
    <div>
      <span data-testid="loading">{String(loading)}</span>
      <span data-testid="error">{error?.message ?? ""}</span>
      <span data-testid="total">{String(totalItems)}</span>
      <span data-testid="needs">
        {needsAttention.map((item) => item.sessionTitle).join("|")}
      </span>
      <span data-testid="active">
        {active.map((item) => item.sessionTitle).join("|")}
      </span>
      <span data-testid="recent">
        {recentActivity.map((item) => item.sessionTitle).join("|")}
      </span>
      <span data-testid="recent-unread">
        {recentActivity
          .map((item) => (item.hasUnread ? "unread" : "read"))
          .join("|")}
      </span>
      <button
        type="button"
        data-testid="refresh"
        onClick={() => void refresh()}
      >
        refresh
      </button>
    </div>
  );
}

function emptyInbox(overrides: Partial<InboxResponse> = {}): InboxResponse {
  return {
    needsAttention: [],
    active: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
    ...overrides,
  };
}

describe("InboxProvider", () => {
  beforeEach(() => {
    resetClientSummaryStoreForTests();
    resetClientQueryControllerForTests();
    mockGetInbox.mockReset();
    mockGetInbox.mockResolvedValue({
      needsAttention: [],
      active: [],
      recentActivity: [],
      unread8h: [],
      unread24h: [],
    });
    remoteState.connection = null;
    activityBus.reset();
    activityBus.on.mockClear();
    window.history.replaceState({}, "", "/inbox");
  });

  afterEach(() => {
    cleanup();
    remoteState.connection = null;
    vi.clearAllMocks();
    activityBus.reset();
    resetClientQueryControllerForTests();
    resetClientSummaryStoreForTests();
  });

  it("does not fetch before remote connection is ready", async () => {
    render(
      <InboxProvider>
        <InboxConsumer />
      </InboxProvider>,
    );

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockGetInbox).not.toHaveBeenCalled();
  });

  it("does not fetch on a login child route", async () => {
    remoteState.connection = { connection: {} };
    window.history.replaceState({}, "", "/login/relay");

    render(
      <InboxProvider>
        <InboxConsumer />
      </InboxProvider>,
    );
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(mockGetInbox).not.toHaveBeenCalled();
  });

  it("fetches once the remote connection becomes available", async () => {
    mockGetInbox.mockResolvedValue(
      emptyInbox({
        active: [
          {
            sessionId: "session-1",
            projectId: "project-1",
            projectName: "Project",
            sessionTitle: "Session 1",
            updatedAt: "2026-06-28T00:00:00.000Z",
          },
        ],
      }),
    );

    const view = render(
      <InboxProvider>
        <InboxConsumer />
      </InboxProvider>,
    );

    expect(mockGetInbox).not.toHaveBeenCalled();

    remoteState.connection = { connection: {} };
    view.rerender(
      <InboxProvider>
        <InboxConsumer />
      </InboxProvider>,
    );

    await waitFor(() => {
      expect(mockGetInbox).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(view.getByTestId("total").textContent).toBe("1");
    });
  });

  it("exposes lineage through refetches and defaults it on older servers", async () => {
    remoteState.connection = { connection: {} };
    const child = {
      sessionId: "child",
      createdBySessionId: "parent",
      projectId: "project-1",
      projectName: "Project",
      sessionTitle: "Child",
      updatedAt: "2026-06-28T00:00:00.000Z",
    };
    const parent = {
      ...child,
      sessionId: "parent",
      createdBySessionId: undefined,
    };
    let current!: ReturnType<typeof useInboxContext>;
    const Probe = () => {
      current = useInboxContext();
      return null;
    };
    // An older server sends neither field.
    mockGetInbox.mockResolvedValue(emptyInbox({ active: [child] }));
    render(
      <InboxProvider>
        <Probe />
      </InboxProvider>,
    );
    await waitFor(() => expect(current.active).toHaveLength(1));
    expect(current.parents).toEqual({});
    expect(current.hiddenChildCounts).toEqual({});

    mockGetInbox.mockResolvedValue(
      emptyInbox({
        active: [child],
        parents: { parent },
        hiddenChildCounts: { parent: 3 },
      }),
    );
    // A background refetch keeps stable tier order and must keep lineage too.
    await act(() => current.refetch());
    expect(current.active[0]?.createdBySessionId).toBe("parent");
    expect(current.parents.parent?.sessionId).toBe("parent");
    expect(current.hiddenChildCounts).toEqual({ parent: 3 });
    expect(current.totalItems).toBe(1);
  });

  it("resets stable inbox ordering when the summary source changes", async () => {
    const macbook = createClientSummaryHostSourceKey("macbook");
    const winnative = createClientSummaryHostSourceKey("winnative");
    remoteState.connection = { connection: {} };
    mockGetInbox
      .mockResolvedValueOnce(
        emptyInbox({
          needsAttention: [
            {
              sessionId: "shared-session",
              projectId: "project-1",
              projectName: "Project",
              sessionTitle: "Mac shared",
              updatedAt: "2026-06-28T00:00:00.000Z",
            },
            {
              sessionId: "mac-other",
              projectId: "project-1",
              projectName: "Project",
              sessionTitle: "Mac other",
              updatedAt: "2026-06-28T00:00:00.000Z",
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        emptyInbox({
          needsAttention: [
            {
              sessionId: "win-new",
              projectId: "project-1",
              projectName: "Project",
              sessionTitle: "Win new",
              updatedAt: "2026-06-28T00:00:00.000Z",
            },
            {
              sessionId: "shared-session",
              projectId: "project-1",
              projectName: "Project",
              sessionTitle: "Win shared",
              updatedAt: "2026-06-28T00:00:00.000Z",
            },
          ],
        }),
      );

    act(() => {
      setCurrentClientSummarySourceKey(macbook);
    });

    const view = render(
      <InboxProvider>
        <InboxConsumer />
      </InboxProvider>,
    );

    await waitFor(() => {
      expect(view.getByTestId("needs").textContent).toBe(
        "Mac shared|Mac other",
      );
    });

    act(() => {
      setCurrentClientSummarySourceKey(winnative);
    });

    await waitFor(() => {
      expect(mockGetInbox).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(view.getByTestId("needs").textContent).toBe("Win new|Win shared");
    });
  });

  it("coalesces refresh and reconnect events through the retained query", async () => {
    vi.useFakeTimers();
    try {
      remoteState.connection = { connection: {} };
      mockGetInbox
        .mockResolvedValueOnce(
          emptyInbox({
            active: [
              {
                sessionId: "session-1",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "Initial",
                updatedAt: "2026-06-28T00:00:00.000Z",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          emptyInbox({
            active: [
              {
                sessionId: "session-1",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "Initial",
                updatedAt: "2026-06-28T00:00:00.000Z",
              },
              {
                sessionId: "session-2",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "After wake",
                updatedAt: "2026-06-28T00:01:00.000Z",
              },
            ],
          }),
        );

      const view = render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockGetInbox).toHaveBeenCalledTimes(1);
      expect(view.getByTestId("total").textContent).toBe("1");

      await act(async () => {
        activityBus.emit("refresh");
        activityBus.emit("reconnect");
        await vi.advanceTimersByTimeAsync(499);
      });
      expect(mockGetInbox).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockGetInbox).toHaveBeenCalledTimes(2);
      expect(view.getByTestId("total").textContent).toBe("2");
    } finally {
      vi.useRealTimers();
    }
  });

  it("patches already-unread session-updated events without refetching the inbox", async () => {
    vi.useFakeTimers();
    try {
      remoteState.connection = { connection: {} };
      mockGetInbox.mockResolvedValueOnce(
        emptyInbox({
          needsAttention: [
            {
              sessionId: "session-1",
              projectId: "project-1",
              projectName: "Project",
              sessionTitle: "Initial",
              updatedAt: "2026-06-28T00:00:00.000Z",
              pendingInputType: "user-question",
              hasUnread: true,
            },
          ],
        }),
      );

      const view = render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockGetInbox).toHaveBeenCalledTimes(1);
      expect(view.getByTestId("needs").textContent).toBe("Initial");

      await act(async () => {
        activityBus.emit("session-updated", {
          type: "session-updated",
          sessionId: "session-1",
          projectId: "project-1",
          title: "Patched title",
          updatedAt: "2026-06-28T00:01:00.000Z",
          timestamp: "2026-06-28T00:01:00.000Z",
        });
        await vi.advanceTimersByTimeAsync(500);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockGetInbox).toHaveBeenCalledTimes(1);
      expect(view.getByTestId("needs").textContent).toBe("Patched title");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refetches known read sessions so activity can mark them unread", async () => {
    vi.useFakeTimers();
    try {
      remoteState.connection = { connection: {} };
      mockGetInbox
        .mockResolvedValueOnce(
          emptyInbox({
            recentActivity: [
              {
                sessionId: "session-read",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "Read session",
                updatedAt: "2026-06-28T00:00:00.000Z",
                hasUnread: false,
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          emptyInbox({
            recentActivity: [
              {
                sessionId: "session-read",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "Updated session",
                updatedAt: "2026-06-28T00:01:00.000Z",
                hasUnread: true,
              },
            ],
          }),
        );

      const view = render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockGetInbox).toHaveBeenCalledTimes(1);
      expect(view.getByTestId("recent-unread").textContent).toBe("read");

      await act(async () => {
        activityBus.emit("session-updated", {
          type: "session-updated",
          sessionId: "session-read",
          projectId: "project-1",
          title: "Updated session",
          updatedAt: "2026-06-28T00:01:00.000Z",
          timestamp: "2026-06-28T00:01:00.000Z",
        });
        await vi.advanceTimersByTimeAsync(500);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockGetInbox).toHaveBeenCalledTimes(2);
      expect(view.getByTestId("recent").textContent).toBe("Updated session");
      expect(view.getByTestId("recent-unread").textContent).toBe("unread");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refetches inbox when a session-updated event is not in known tiers", async () => {
    vi.useFakeTimers();
    try {
      remoteState.connection = { connection: {} };
      mockGetInbox.mockResolvedValueOnce(emptyInbox()).mockResolvedValueOnce(
        emptyInbox({
          recentActivity: [
            {
              sessionId: "session-2",
              projectId: "project-1",
              projectName: "Project",
              sessionTitle: "Discovered",
              updatedAt: "2026-06-28T00:01:00.000Z",
            },
          ],
        }),
      );

      const view = render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockGetInbox).toHaveBeenCalledTimes(1);

      await act(async () => {
        activityBus.emit("session-updated", {
          type: "session-updated",
          sessionId: "session-2",
          projectId: "project-1",
          title: "Discovered",
          updatedAt: "2026-06-28T00:01:00.000Z",
          timestamp: "2026-06-28T00:01:00.000Z",
        });
        await vi.advanceTimersByTimeAsync(500);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockGetInbox).toHaveBeenCalledTimes(2);
      expect(view.getByTestId("total").textContent).toBe("1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refetches inbox for unread-tier session-updated promotions", async () => {
    vi.useFakeTimers();
    try {
      remoteState.connection = { connection: {} };
      mockGetInbox
        .mockResolvedValueOnce(
          emptyInbox({
            unread24h: [
              {
                sessionId: "session-3",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "Unread",
                updatedAt: "2026-06-27T23:00:00.000Z",
                hasUnread: true,
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          emptyInbox({
            recentActivity: [
              {
                sessionId: "session-3",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "Unread updated",
                updatedAt: "2026-06-28T00:01:00.000Z",
                hasUnread: true,
              },
            ],
          }),
        );

      const view = render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockGetInbox).toHaveBeenCalledTimes(1);

      await act(async () => {
        activityBus.emit("session-updated", {
          type: "session-updated",
          sessionId: "session-3",
          projectId: "project-1",
          title: "Unread updated",
          updatedAt: "2026-06-28T00:01:00.000Z",
          timestamp: "2026-06-28T00:01:00.000Z",
        });
        await vi.advanceTimersByTimeAsync(500);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockGetInbox).toHaveBeenCalledTimes(2);
      expect(view.getByTestId("total").textContent).toBe("1");
    } finally {
      vi.useRealTimers();
    }
  });

  it("refetches inbox when project queue membership can change tiers", async () => {
    vi.useFakeTimers();
    try {
      remoteState.connection = { connection: {} };
      mockGetInbox
        .mockResolvedValueOnce(
          emptyInbox({
            recentActivity: [
              {
                sessionId: "session-4",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "Queued later",
                updatedAt: "2026-06-28T00:00:00.000Z",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          emptyInbox({
            active: [
              {
                sessionId: "session-4",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "Queued later",
                updatedAt: "2026-06-28T00:00:00.000Z",
              },
            ],
          }),
        );

      const view = render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockGetInbox).toHaveBeenCalledTimes(1);
      expect(view.getByTestId("recent").textContent).toBe("Queued later");
      expect(view.getByTestId("active").textContent).toBe("");

      await act(async () => {
        activityBus.emit("project-queue-changed", {
          type: "project-queue-changed",
          projectId: "project-1",
          items: [
            {
              id: "queue-1",
              projectId: "project-1",
              target: { type: "existing-session", sessionId: "session-4" },
              messagePreview: "Queued work",
              message: { text: "Queued work" },
              createdAt: "2026-06-28T00:01:00.000Z",
              updatedAt: "2026-06-28T00:01:00.000Z",
              status: "queued",
              attachmentCount: 0,
            },
          ],
          reason: "created",
          timestamp: "2026-06-28T00:01:00.000Z",
        });
        await vi.advanceTimersByTimeAsync(500);
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockGetInbox).toHaveBeenCalledTimes(2);
      expect(view.getByTestId("recent").textContent).toBe("");
      expect(view.getByTestId("active").textContent).toBe("Queued later");
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves stable order on revalidation and server order on refresh", async () => {
    vi.useFakeTimers();
    try {
      remoteState.connection = { connection: {} };
      mockGetInbox
        .mockResolvedValueOnce(
          emptyInbox({
            needsAttention: [
              {
                sessionId: "session-a",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "A",
                updatedAt: "2026-06-28T00:00:00.000Z",
              },
              {
                sessionId: "session-b",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "B",
                updatedAt: "2026-06-28T00:00:00.000Z",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          emptyInbox({
            needsAttention: [
              {
                sessionId: "session-b",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "B",
                updatedAt: "2026-06-28T00:01:00.000Z",
              },
              {
                sessionId: "session-a",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "A",
                updatedAt: "2026-06-28T00:01:00.000Z",
              },
            ],
          }),
        )
        .mockResolvedValueOnce(
          emptyInbox({
            needsAttention: [
              {
                sessionId: "session-b",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "B",
                updatedAt: "2026-06-28T00:02:00.000Z",
              },
              {
                sessionId: "session-a",
                projectId: "project-1",
                projectName: "Project",
                sessionTitle: "A",
                updatedAt: "2026-06-28T00:02:00.000Z",
              },
            ],
          }),
        );

      const view = render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );

      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(view.getByTestId("needs").textContent).toBe("A|B");

      await act(async () => {
        activityBus.emit("refresh");
        await vi.advanceTimersByTimeAsync(500);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockGetInbox).toHaveBeenCalledTimes(2);
      expect(view.getByTestId("needs").textContent).toBe("A|B");

      await act(async () => {
        fireEvent.click(view.getByTestId("refresh"));
        await Promise.resolve();
        await Promise.resolve();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(mockGetInbox).toHaveBeenCalledTimes(3);
      expect(view.getByTestId("needs").textContent).toBe("B|A");
    } finally {
      vi.useRealTimers();
    }
  });

  it("asks only servers advertising session labels for hidden sessions", async () => {
    remoteState.connection = { connection: {} };
    const sourceKey = getCurrentClientSummarySourceKey();
    const storageKey = `yep-anywhere-inbox-include-hidden:${encodeURIComponent(sourceKey)}`;
    const setIncludeHidden = (value: boolean) => {
      localStorage.setItem(storageKey, String(value));
      invalidateLocalStorageValues(storageKey);
    };
    const hiddenArgs = () =>
      mockGetInbox.mock.calls.map((call) => (call as unknown[])[2]);
    try {
      setIncludeHidden(true);
      const older = render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );
      await waitFor(() => expect(mockGetInbox).toHaveBeenCalled());
      expect(hiddenArgs().every((hidden) => !hidden)).toBe(true);
      older.unmount();

      resetClientQueryControllerForTests();
      await ensureClientQuery({
        sourceKey,
        key: VERSION_QUERY_KEY,
        fetcher: async () =>
          ({
            capabilities: [SESSION_LABELS_CAPABILITY],
          }) as unknown as VersionInfo,
        applySnapshot: applyVersionSnapshot,
      });
      mockGetInbox.mockClear();
      render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );
      // The default Inbox is read alongside the hidden one, never replaced.
      await waitFor(() =>
        expect(hiddenArgs()).toEqual(expect.arrayContaining([false, true])),
      );

      // Turning it off asks nothing new: the default Inbox stayed live.
      mockGetInbox.mockClear();
      await act(async () => setIncludeHidden(false));
      expect(hiddenArgs()).toEqual([]);
    } finally {
      localStorage.removeItem(storageKey);
      invalidateLocalStorageValues(storageKey);
      resetVersionQueryForTests();
    }
  });

  describe("Show hidden", () => {
    const item = (sessionId: string, sessionTitle: string) => ({
      sessionId,
      projectId: "project-1",
      projectName: "Project",
      sessionTitle,
      updatedAt: "2026-12-16T00:00:00.000Z",
      hasUnread: false,
    });
    let sourceKey: ClientSummarySourceKey;
    let storageKey: string;
    const setIncludeHidden = (value: boolean) => {
      localStorage.setItem(storageKey, String(value));
      invalidateLocalStorageValues(storageKey);
    };
    /** Answers by the mode each call was admitted with. */
    const answerByMode = (
      answer: (includeHidden: boolean) => Promise<InboxResponse>,
    ) =>
      mockGetInbox.mockImplementation(((...args: unknown[]) =>
        answer(args[2] === true)) as never);
    const ids = (inbox: InboxResponse) =>
      inbox.needsAttention.map((entry) => entry.sessionId);

    beforeEach(async () => {
      remoteState.connection = { connection: {} };
      sourceKey = getCurrentClientSummarySourceKey();
      storageKey = `yep-anywhere-inbox-include-hidden:${encodeURIComponent(sourceKey)}`;
      await ensureClientQuery({
        sourceKey,
        key: VERSION_QUERY_KEY,
        fetcher: async () =>
          ({
            capabilities: [SESSION_LABELS_CAPABILITY],
          }) as unknown as VersionInfo,
        applySnapshot: applyVersionSnapshot,
      });
    });

    afterEach(() => {
      // Unmount before the resets below, which would otherwise notify it.
      cleanup();
      localStorage.removeItem(storageKey);
      invalidateLocalStorageValues(storageKey);
      resetVersionQueryForTests();
    });

    it("discards an includeHidden response that settles after Show hidden is turned off", async () => {
      let settleHidden: ((inbox: InboxResponse) => void) | undefined;
      answerByMode((includeHidden) =>
        includeHidden
          ? new Promise((resolve) => {
              settleHidden = resolve;
            })
          : Promise.resolve(emptyInbox({ needsAttention: [item("a", "A")] })),
      );
      setIncludeHidden(true);
      const view = render(
        <InboxProvider>
          <InboxConsumer />
        </InboxProvider>,
      );
      await waitFor(() => expect(settleHidden).toBeDefined());

      act(() => setIncludeHidden(false));
      await waitFor(() =>
        expect(view.getByTestId("needs").textContent).toBe("A"),
      );

      await act(async () => {
        settleHidden?.(
          emptyInbox({
            needsAttention: [item("a", "A"), item("h", "Hidden")],
          }),
        );
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(view.getByTestId("needs").textContent).toBe("A");
      // Discarded outright, not parked for the next time Show hidden is on.
      expect(
        getClientSummarySnapshotForSource(sourceKey).hiddenInbox,
      ).toBeUndefined();
    });

    it("settles dismissed attention by the shown view, and by the default one only until it loads", async () => {
      const asking = emptyInbox({
        needsAttention: [
          {
            ...item("child", "Child"),
            createdBySessionId: "boss",
            pendingInputType: "tool-approval",
          },
        ],
        parents: { boss: item("boss", "Boss") },
      });
      let hiddenAnswer = Promise.resolve(emptyInbox());
      let defaultAnswer = emptyInbox();
      answerByMode((includeHidden) =>
        includeHidden ? hiddenAnswer : Promise.resolve(defaultAnswer),
      );
      setIncludeHidden(true);
      let current!: ReturnType<typeof useInboxContext>;
      let trees!: ReturnType<typeof useInboxTreeExpansion>;
      const Probe = () => {
        current = useInboxContext();
        const { inbox, parents, hiddenChildCounts } = current;
        trees = useInboxTreeExpansion(
          groupInboxSections({
            sections: splitInboxSections(inbox),
            parents,
            hiddenChildCounts,
          }),
          current.settledNeedsAttention,
        );
        return null;
      };
      render(
        <InboxProvider>
          <Probe />
        </InboxProvider>,
      );
      await waitFor(() =>
        expect(
          getClientSummarySnapshotForSource(sourceKey).hiddenInbox,
        ).toBeDefined(),
      );
      await act(async () => setIncludeHidden(false));
      // From here on the default view lists the request, answered or not.
      defaultAnswer = asking;
      await act(() => current.refetch());
      expect(trees.isExpanded("boss")).toBe(true);
      act(() => trees.toggle("boss"));
      expect(trees.isExpanded("boss")).toBe(false);

      // Show hidden still has its old rows, which do not answer the request.
      let settleHidden!: (inbox: InboxResponse) => void;
      hiddenAnswer = new Promise((resolve) => {
        settleHidden = resolve;
      });
      await act(async () => setIncludeHidden(true));
      expect(current.includeHidden).toBe(true);
      expect(current.needsAttention).toEqual([]);
      await act(async () => settleHidden(asking));
      await waitFor(() => expect(current.needsAttention).toHaveLength(1));
      expect(trees.isExpanded("boss")).toBe(false);

      hiddenAnswer = Promise.resolve(emptyInbox());
      await act(() => current.refetch());
      expect(current.needsAttention).toEqual([]);
      expect(
        ids(selectInboxResponse(getClientSummarySnapshotForSource(sourceKey))),
      ).toEqual(["child"]);
      hiddenAnswer = Promise.resolve(asking);
      await act(() => current.refetch());
      expect(current.needsAttention).toHaveLength(1);
      expect(trees.isExpanded("boss")).toBe(true);
    });

    it("keeps the default Inbox refreshing while Show hidden is on", async () => {
      let defaultRows = [item("a", "A")];
      answerByMode(async (includeHidden) =>
        emptyInbox({
          needsAttention: includeHidden
            ? [item("a", "A"), item("h", "Hidden")]
            : defaultRows,
        }),
      );
      setIncludeHidden(true);
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <InboxProvider>
            <InboxConsumer />
          </InboxProvider>,
        );
      });
      await waitFor(() =>
        expect(view.getByTestId("needs").textContent).toBe("A|Hidden"),
      );
      await waitFor(() =>
        expect(
          ids(
            selectInboxResponse(getClientSummarySnapshotForSource(sourceKey)),
          ),
        ).toEqual(["a"]),
      );

      // Activity on the host changes the default Inbox, which Multi-Host
      // Inbox borrows for the current host and the sidebar counts read.
      defaultRows = [item("a", "A"), item("b", "B")];
      mockGetInbox.mockClear();
      await act(async () => activityBus.emit("refresh"));
      await waitFor(
        () =>
          expect(
            ids(
              selectInboxResponse(getClientSummarySnapshotForSource(sourceKey)),
            ),
          ).toEqual(["a", "b"]),
        { timeout: 3000 },
      );
      expect(
        mockGetInbox.mock.calls.map((call) => (call as unknown[])[2]),
      ).toContain(false);
      // The view still shows the hidden membership.
      expect(view.getByTestId("needs").textContent).toBe("A|Hidden");
    });

    it("keeps hidden rows out of the default Inbox that Multi-Host Inbox reads", async () => {
      answerByMode(async (includeHidden) =>
        emptyInbox({
          needsAttention: includeHidden
            ? [item("a", "A"), item("h", "Hidden")]
            : [item("a", "A")],
        }),
      );
      let view!: ReturnType<typeof render>;
      await act(async () => {
        view = render(
          <InboxProvider>
            <InboxConsumer />
          </InboxProvider>,
        );
      });
      await waitFor(() =>
        expect(view.getByTestId("needs").textContent).toBe("A"),
      );

      await act(async () => setIncludeHidden(true));
      await waitFor(() =>
        expect(view.getByTestId("needs").textContent).toBe("A|Hidden"),
      );
      const state = getClientSummarySnapshotForSource(sourceKey);
      // `useMultiHostInboxSources` and the sidebar counts read the default.
      expect(ids(selectInboxResponse(state))).toEqual(["a"]);
      expect(ids(selectInboxResponse(state, "includeHidden"))).toEqual([
        "a",
        "h",
      ]);
    });
  });
});
