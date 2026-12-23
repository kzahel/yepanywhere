import { SERVER_CAPABILITIES } from "@yep-anywhere/shared";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import { isBodyTrimmed } from "@yep-anywhere/shared/transcript/trimmedBody";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SourceRuntimeProvider } from "../../contexts/SourceRuntimeContext";
import {
  prompt,
  toolCall,
  toolResult,
  trimmingRuntime,
  TrimmingServer,
  TRIMMED_SOURCE_KEY,
} from "../../lib/sessionDetail/__fixtures__/trimmingServer";
import {
  applyVersionSnapshot,
  resetVersionQueryForTests,
  VERSION_QUERY_KEY,
} from "../../lib/versionQuery";
import { invalidateLocalStorageValues } from "../../lib/localStorageValue";
import { UI_KEYS } from "../../lib/storageKeys";
import { setConversationViewPreference } from "../useConversationView";
import {
  __resetDeveloperModeForTest,
  useDeveloperMode,
} from "../useDeveloperMode";
import { useSessionMessages } from "../useSessionMessages";

const TURN = [
  prompt("ask", 0),
  toolCall("a", 1),
  toolResult("a", 2),
  toolCall("b", 3),
  toolResult("b", 4),
];

function mount(server: TrimmingServer, runtime = trimmingRuntime(server)) {
  const view = renderHook(
    ({ sessionId }) => useSessionMessages({ projectId: "proj-1", sessionId }),
    {
      initialProps: { sessionId: "sess-1" },
      wrapper: ({ children }: { children: ReactNode }) => (
        <SourceRuntimeProvider runtime={runtime}>
          {children}
        </SourceRuntimeProvider>
      ),
    },
  );
  return { ...view, runtime };
}

describe("useSessionMessages with trimmed conversation loading", () => {
  beforeEach(() => {
    localStorage.clear();
    setConversationViewPreference(true);
    const { result } = renderHook(() => useDeveloperMode());
    act(() => result.current.setTrimmedConversationLoadingEnabled(true));
    applyVersionSnapshot(
      {
        current: "0.15.2",
        capabilities: [SERVER_CAPABILITIES.condensedSessionDetail.name],
      } as never,
      {
        sourceKey: TRIMMED_SOURCE_KEY,
        key: VERSION_QUERY_KEY,
        coverage: {},
        requestStartedAt: Date.now(),
      } as never,
    );
  });

  afterEach(() => {
    cleanup();
    __resetDeveloperModeForTest();
    resetVersionQueryForTests();
    localStorage.clear();
    invalidateLocalStorageValues();
  });

  it("completes a mounted transcript when Conversation View turns off", async () => {
    const server = new TrimmingServer(TURN);
    const { result } = mount(server);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(server.windowRequests[0]?.view).toBe("conversation");
    expect(result.current.messages.filter(isBodyTrimmed)).toHaveLength(4);

    act(() => setConversationViewPreference(false));
    await waitFor(() => expect(server.hydrations).toHaveLength(1));
    await act(async () => server.hydrations[0]?.answer());

    expect(result.current.messages.some(isBodyTrimmed)).toBe(false);
    expect(result.current.messages.map(getMessageId)).toEqual(
      TURN.map(getMessageId),
    );
    expect(result.current.loading).toBe(false);
  });

  it("replaces the window in full, still mounted, when messages are gone", async () => {
    const server = new TrimmingServer(TURN);
    const { result } = mount(server);
    await waitFor(() => expect(result.current.loading).toBe(false));

    server.transcript = TURN.slice(0, 3);
    let hydrated: Promise<boolean> | undefined;
    act(() => {
      hydrated = result.current.messageHydration.hydrate(["b-use"]);
    });
    await waitFor(() => expect(server.hydrations).toHaveLength(1));
    await act(async () => server.hydrations[0]?.answer());
    expect(await hydrated).toBe(false);

    await waitFor(() =>
      expect(result.current.messages.map(getMessageId)).toEqual([
        "ask",
        "a-use",
        "a-result",
      ]),
    );
    expect(result.current.loading).toBe(false);
    expect(result.current.messages.some(isBodyTrimmed)).toBe(false);
    expect(server.windowRequests.map((request) => request.view)).toEqual([
      "conversation",
      undefined,
    ]);
  });

  it("drops a reply that arrives after switching sessions", async () => {
    const server = new TrimmingServer(TURN);
    const { result, rerender } = mount(server);
    await waitFor(() => expect(result.current.loading).toBe(false));
    act(() => {
      void result.current.messageHydration.hydrate(["a-use"]);
    });
    await waitFor(() => expect(server.hydrations).toHaveLength(1));

    rerender({ sessionId: "sess-2" });
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(server.hydrations[0]?.signal?.aborted).toBe(true);
    await act(async () => server.hydrations[0]?.answer());

    expect(result.current.messages.filter(isBodyTrimmed)).toHaveLength(4);
    expect(result.current.messageHydration.statusOf(["a-use"])).toBe("idle");
  });

  it("recovers from a failed catch-up with a complete window", async () => {
    const server = new TrimmingServer(TURN);
    const { result } = mount(server);
    await waitFor(() => expect(result.current.loading).toBe(false));
    server.failCatchUps = true;
    await act(() => result.current.fetchNewMessages());
    expect(
      server.windowRequests.map(({ afterMessageId, view }) => ({
        afterMessageId,
        view,
      })),
    ).toEqual([
      { afterMessageId: undefined, view: "conversation" },
      { afterMessageId: "b-result", view: undefined },
      { afterMessageId: undefined, view: undefined },
    ]);
    expect(result.current.messages.some(isBodyTrimmed)).toBe(false);

    // A reprojection the reader did not wait on can still be trimmed.
    await act(() => result.current.refreshTranscriptTail());
    expect(server.windowRequests.at(-1)?.view).toBe("conversation");
  });

  it("keeps a recovered window when the refresh it overtook arrives", async () => {
    localStorage.setItem(UI_KEYS.sessionInitialHistoryCompactions, "unlimited");
    localStorage.setItem(UI_KEYS.sessionTranscriptCacheBudgetMb, "24");
    invalidateLocalStorageValues();
    const server = new TrimmingServer(TURN);
    const first = mount(server);
    await waitFor(() => expect(first.result.current.loading).toBe(false));
    first.unmount();

    // Reopened from the cache, while its trimmed refresh is still on its way.
    server.holdWindows = true;
    const { result } = mount(server, first.runtime);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(server.windowRequests.at(-1)).toMatchObject({
      fullHistory: true,
      view: "conversation",
    });
    act(() => setConversationViewPreference(false));
    await waitFor(() => expect(server.hydrations).toHaveLength(1));
    server.transcript = TURN.slice(0, 3);
    await act(async () =>
      server.hydrations[0]?.answer({ messages: [], missingIds: ["b-use"] }),
    );
    await waitFor(() => expect(server.heldWindows).toHaveLength(2));
    // Both replies land together: recovery commits, then the refresh arrives
    // before anything that waits for the recovery runs.
    await act(async () => {
      server.heldWindows[1]?.();
      server.heldWindows[0]?.();
    });

    expect(result.current.messages.map(getMessageId)).toEqual([
      "ask",
      "a-use",
      "a-result",
    ]);
    expect(result.current.messages.some(isBodyTrimmed)).toBe(false);
    expect(result.current.loading).toBe(false);
    expect(server.windowRequests).toHaveLength(3);
  });

  it("fetches again when a catch-up was overtaken by another window", async () => {
    const server = new TrimmingServer(TURN);
    const { result } = mount(server);
    await waitFor(() => expect(result.current.loading).toBe(false));
    server.holdWindows = true;
    let caughtUp: Promise<void> | undefined;
    act(() => {
      caughtUp = result.current.fetchNewMessages();
    });
    act(() => {
      void result.current.messageHydration.hydrate(["b-use"]);
    });
    await waitFor(() => expect(server.hydrations).toHaveLength(1));
    // The catch-up was read before the rewind that hydration then reveals.
    server.transcript = [...TURN.slice(0, 3), prompt("instead", 5)];
    await act(async () => server.hydrations[0]?.answer());
    server.holdWindows = false;
    await act(async () => {
      server.heldWindows[0]?.();
      await caughtUp;
    });
    expect(result.current.messages.map(getMessageId)).toEqual([
      "ask",
      "a-use",
      "a-result",
      "instead",
    ]);
    expect(
      server.windowRequests.map(({ afterMessageId }) => afterMessageId),
    ).toEqual([undefined, "b-result", undefined]);
  });

  it("keeps a new row whose catch-up lost to a window read before it", async () => {
    const server = new TrimmingServer([prompt("older"), ...TURN]);
    server.olderCount = 1;
    const { result } = mount(server);
    await waitFor(() => expect(result.current.loading).toBe(false));
    // Nothing precedes the window any more, so Load older reads it again.
    server.transcript = TURN;
    server.olderCount = 0;
    server.holdWindows = true;
    let older: Promise<void> | undefined;
    act(() => {
      older = result.current.loadOlderMessages();
    });
    await act(async () => server.heldWindows[0]?.());
    expect(server.heldWindows).toHaveLength(2);
    server.transcript = [...TURN, prompt("new", 5)];
    let caughtUp: Promise<void> | undefined;
    act(() => {
      caughtUp = result.current.fetchNewMessages();
    });
    expect(server.heldWindows).toHaveLength(3);
    server.holdWindows = false;
    await act(async () => {
      server.heldWindows[1]?.();
      await older;
      server.heldWindows[2]?.();
      await caughtUp;
    });
    expect(result.current.messages.map(getMessageId)).toEqual([
      ...TURN.map(getMessageId),
      "new",
    ]);
    expect(server.windowRequests).toHaveLength(5);
  });

  it("reads the first saved rows complete, beside the live ones", async () => {
    const server = new TrimmingServer([], "opencode");
    const { result } = mount(server);
    await waitFor(() => expect(result.current.loading).toBe(false));
    const live = [toolCall("a"), toolResult("a")];
    act(() => {
      live.forEach(({ timestamp: _none, ...row }, index) => {
        result.current.handleStreamMessageEvent({
          ...row,
          uuid: `made-up-${index}`,
        });
      });
    });
    server.transcript = TURN.slice(0, 3);
    await act(() => result.current.fetchNewMessages());
    expect(result.current.messages.map(getMessageId)).toEqual(
      expect.arrayContaining(["ask", "a-use", "a-result"]),
    );
    expect(result.current.messages.some(isBodyTrimmed)).toBe(false);
  });

  it("requests search pages complete, since hydration cannot fill them", async () => {
    const server = new TrimmingServer(TURN);
    const { result } = mount(server);
    await waitFor(() => expect(result.current.loading).toBe(false));
    const page = await result.current.readOlderSearchPage("b-use");
    expect(server.windowRequests.at(-1)?.view).toBeUndefined();
    expect(page.messages.some(isBodyTrimmed)).toBe(false);
  });
});
