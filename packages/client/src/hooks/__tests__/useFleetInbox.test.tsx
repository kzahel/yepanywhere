// @vitest-environment jsdom

import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import type {
  FleetHostSummary,
  FleetInboxItem,
  FleetInboxResponse,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FleetEventHandlers, FleetEventsExit } from "../../api/fleetInbox";
import { resetActingPrincipalForTests } from "../useActingPrincipal";
import { useFleetInbox, useFleetInboxScope } from "../useFleetInbox";

interface OpenStream {
  handlers: FleetEventHandlers;
  signal: AbortSignal;
  end: (exit: FleetEventsExit) => void;
  fail: (error: unknown) => void;
}

const { api, server, getActingPrincipal } = vi.hoisted(() => ({
  getActingPrincipal: vi.fn(),
  api: {
    getFleetInbox: vi.fn(),
    subscribeFleetEvents: vi.fn(),
    isFleetRefused: (error: unknown) =>
      [401, 403, 404].includes((error as { status?: number }).status ?? 0),
  },
  server: {
    sourceKey: "local",
    settingsLoading: false,
    capabilities: ["fleet-inbox"] as string[],
    username: null as string | null,
    remoteClient: false,
    auth: {
      isLoading: false,
      isAuthenticated: true,
      authEnabled: true,
      authDisabledByEnv: false,
      hasDesktopToken: false,
    } as {
      isLoading: boolean;
      isAuthenticated: boolean;
      authEnabled: boolean;
      authDisabledByEnv: boolean;
      hasDesktopToken: boolean;
    } | null,
  },
}));

vi.mock("../../api/fleetInbox", () => api);
vi.mock("../../contexts/AuthContext", () => ({
  useOptionalAuth: () => server.auth,
}));
vi.mock("../../lib/clientSummarySourceKey", () => ({
  useClientSummarySourceKey: () => server.sourceKey,
}));
vi.mock("../../lib/sourceRuntime", () => ({
  getSourceRuntimeRegistry: () => ({
    getOrCreateSourceRuntime: () => ({
      transport: { fetch: getActingPrincipal },
    }),
  }),
}));
vi.mock("../../lib/connection", () => ({
  isRemoteClient: () => server.remoteClient,
}));
vi.mock("../useVersion", () => ({
  useVersion: () => ({ version: { capabilities: server.capabilities } }),
}));
vi.mock("../useServerSettings", () => ({
  useServerSettings: () => ({
    settings: { limitedUsersEnabled: server.username !== null },
    isLoading: server.settingsLoading,
  }),
}));

const host = (
  serverId: string,
  extra: Partial<FleetHostSummary> = {},
): FleetHostSummary => ({
  serverId,
  local: serverId === "hub",
  status: "connected",
  ...extra,
});

const snapshot = (
  revision: number,
  hosts = [host("hub"), host("gym")],
): FleetInboxResponse => ({
  revision,
  observedAt: "2026-12-26T00:00:00.000Z",
  hosts,
  needsAttention: [],
  active: [],
  recentActivity: [],
  unread8h: [],
  unread24h: [],
});

const row = (serverId: string, sessionId: string): FleetInboxItem => ({
  serverId,
  sessionId,
  projectId: "p",
  projectName: "yep",
  sessionTitle: sessionId,
  updatedAt: "2026-12-26T00:00:00.000Z",
});

/** A snapshot whose tiers list `server:session` keys in the server's order. */
const ordered = (
  revision: number,
  tiers: { active?: string[]; needsAttention?: string[] },
): FleetInboxResponse => {
  const rows = (keys: string[] = []) =>
    keys.map((key) => {
      const [serverId = "", sessionId = ""] = key.split(":");
      return row(serverId, sessionId);
    });
  return {
    ...snapshot(revision),
    active: rows(tiers.active),
    needsAttention: rows(tiers.needsAttention),
  };
};

const keys = (rows: FleetInboxItem[] | undefined) =>
  rows?.map(({ serverId, sessionId }) => `${serverId}:${sessionId}`);

let streams: OpenStream[];

beforeEach(() => {
  streams = [];
  resetActingPrincipalForTests();
  getActingPrincipal.mockReset();
  getActingPrincipal.mockImplementation(async () => ({
    username: server.username,
  }));
  server.sourceKey = "local";
  server.settingsLoading = false;
  server.capabilities = ["fleet-inbox"];
  server.username = null;
  server.remoteClient = false;
  server.auth = {
    isLoading: false,
    isAuthenticated: true,
    authEnabled: true,
    authDisabledByEnv: false,
    hasDesktopToken: false,
  };
  api.getFleetInbox.mockReset();
  api.subscribeFleetEvents.mockReset();
  api.subscribeFleetEvents.mockImplementation(
    (handlers: FleetEventHandlers, signal: AbortSignal) =>
      new Promise<FleetEventsExit>((end, fail) => {
        streams.push({ handlers, signal, end, fail });
        signal.addEventListener("abort", () => end({ kind: "aborted" }));
      }),
  );
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

/** A read the test settles by hand. */
function pendingRead() {
  let settle!: (response: FleetInboxResponse) => void;
  api.getFleetInbox.mockImplementationOnce(
    () => new Promise<FleetInboxResponse>((resolve) => (settle = resolve)),
  );
  return (response: FleetInboxResponse) => settle(response);
}

describe("useFleetInbox live", () => {
  it("shows the stream's first snapshot without a separate read", async () => {
    const { result } = renderHook(() => useFleetInbox("live"));
    expect(result.current.loading).toBe(true);
    act(() => streams[0]?.handlers.onSnapshot(snapshot(4)));
    expect(result.current.snapshot?.revision).toBe(4);
    expect(result.current.loading).toBe(false);
    expect(api.getFleetInbox).not.toHaveBeenCalled();
  });

  it("updates one host in place and leaves the rows unread", () => {
    const { result } = renderHook(() => useFleetInbox("live"));
    act(() => streams[0]?.handlers.onSnapshot(snapshot(4)));
    const before = result.current.snapshot;
    act(() =>
      streams[0]?.handlers.onHostStatus(
        host("gym", { status: "reconnecting", stale: true }),
      ),
    );
    expect(result.current.snapshot?.hosts).toEqual([
      host("hub"),
      host("gym", { status: "reconnecting", stale: true }),
    ]);
    expect(result.current.snapshot?.active).toBe(before?.active);
    expect(api.getFleetInbox).not.toHaveBeenCalled();
  });

  it("answers a burst of updates with one read at a time", async () => {
    const { result } = renderHook(() => useFleetInbox("live"));
    act(() => streams[0]?.handlers.onSnapshot(snapshot(4)));

    const first = pendingRead();
    const second = pendingRead();
    act(() => {
      // Already shown: a revision at or below the snapshot's reads nothing.
      streams[0]?.handlers.onUpdated(4);
      streams[0]?.handlers.onUpdated(5);
      streams[0]?.handlers.onUpdated(6);
      streams[0]?.handlers.onUpdated(7);
    });
    expect(api.getFleetInbox).toHaveBeenCalledTimes(1);

    await act(async () => first(snapshot(6)));
    // The updates that arrived meanwhile cost exactly one more read.
    expect(api.getFleetInbox).toHaveBeenCalledTimes(2);
    await act(async () => second(snapshot(7)));
    expect(result.current.snapshot?.revision).toBe(7);
    expect(api.getFleetInbox).toHaveBeenCalledTimes(2);
  });

  it("reconnects after the stream closes, backing off until a snapshot", async () => {
    vi.useFakeTimers();
    renderHook(() => useFleetInbox("live"));
    await act(async () => streams[0]?.end({ kind: "closed" }));
    await act(async () => vi.advanceTimersByTime(999));
    expect(streams).toHaveLength(1);
    await act(async () => vi.advanceTimersByTime(1));
    expect(streams).toHaveLength(2);

    await act(async () => streams[1]?.end({ kind: "closed" }));
    await act(async () => vi.advanceTimersByTime(1999));
    expect(streams).toHaveLength(2);
    await act(async () => vi.advanceTimersByTime(1));
    expect(streams).toHaveLength(3);

    // A snapshot proves the stream works again: the next wait is short.
    await act(async () => {
      streams[2]?.handlers.onSnapshot(snapshot(1));
      streams[2]?.end({ kind: "closed" });
    });
    await act(async () => vi.advanceTimersByTime(1000));
    expect(streams).toHaveLength(4);
  });

  it("releases its stream and pending reconnect on unmount", async () => {
    vi.useFakeTimers();
    const { unmount } = renderHook(() => useFleetInbox("live"));
    await act(async () => streams[0]?.end({ kind: "closed" }));
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
    expect(streams[0]?.signal.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(streams).toHaveLength(1);
  });

  it("reads once when the stream fails, and keeps what it has shown", async () => {
    vi.useFakeTimers();
    api.getFleetInbox.mockResolvedValue(snapshot(9));
    const { result } = renderHook(() => useFleetInbox("live"));
    act(() => streams[0]?.handlers.onSnapshot(snapshot(4)));
    await act(async () => streams[0]?.fail(new Error("socket closed")));
    expect(api.getFleetInbox).toHaveBeenCalledTimes(1);
    expect(result.current.snapshot?.revision).toBe(9);
    expect(result.current.error).toBeNull();
    // One reconnect is pending; nothing polls in the meantime.
    expect(vi.getTimerCount()).toBe(1);
  });

  it("warns over the last rows when neither the stream nor a read works", async () => {
    vi.useFakeTimers();
    api.getFleetInbox.mockRejectedValue(new Error("hub unreachable"));
    const { result } = renderHook(() => useFleetInbox("live"));
    act(() => streams[0]?.handlers.onSnapshot(snapshot(4)));
    await act(async () => streams[0]?.fail(new Error("socket closed")));
    expect(result.current.snapshot?.revision).toBe(4);
    expect(result.current.error?.message).toBe("hub unreachable");
  });

  it.each([401, 403, 404])(
    "stops reconnecting when the fallback read is refused with %i",
    async (status) => {
      vi.useFakeTimers();
      api.getFleetInbox.mockRejectedValue(
        Object.assign(new Error("refused"), { status }),
      );
      const { result } = renderHook(() => useFleetInbox("live"));
      await act(async () => streams[0]?.fail(new Error("socket closed")));
      expect(result.current).toMatchObject({
        unavailable: true,
        loading: false,
        error: null,
      });
      expect(vi.getTimerCount()).toBe(0);
      await act(async () => vi.advanceTimersByTime(60_000));
      expect(streams).toHaveLength(1);
      expect(api.getFleetInbox).toHaveBeenCalledOnce();
    },
  );

  it("closes a live stream when a reread is refused", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useFleetInbox("live"));
    act(() => streams[0]?.handlers.onSnapshot(snapshot(4)));
    api.getFleetInbox.mockRejectedValueOnce(
      Object.assign(new Error("refused"), { status: 403 }),
    );
    await act(async () => streams[0]?.handlers.onUpdated(5));
    expect(result.current.unavailable).toBe(true);
    expect(streams[0]?.signal.aborted).toBe(true);
    await act(async () => vi.advanceTimersByTime(60_000));
    expect(streams).toHaveLength(1);
  });

  it("stops for good when the server refuses", async () => {
    vi.useFakeTimers();
    const { result } = renderHook(() => useFleetInbox("live"));
    await act(async () => streams[0]?.end({ kind: "forbidden" }));
    expect(result.current).toMatchObject({
      unavailable: true,
      loading: false,
      error: null,
    });
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useFleetInbox row order", () => {
  /** Live, showing `first`, with a helper that publishes one update. */
  async function follow(first: FleetInboxResponse) {
    const view = renderHook(() => useFleetInbox("live"));
    act(() => streams.at(-1)?.handlers.onSnapshot(first));
    const update = async (next: FleetInboxResponse) => {
      api.getFleetInbox.mockResolvedValueOnce(next);
      await act(async () => streams.at(-1)?.handlers.onUpdated(next.revision));
    };
    const active = () => keys(view.result.current.snapshot?.active);
    return { ...view, update, active };
  }

  it("keeps rows in place while updates reorder them on the server", async () => {
    // The same session id on two servers is two rows.
    const { active, update } = await follow(
      ordered(1, { active: ["hub:a", "gym:a", "hub:b"] }),
    );
    await update(ordered(2, { active: ["hub:b", "gym:a", "hub:a"] }));
    expect(active()).toEqual(["hub:a", "gym:a", "hub:b"]);

    // New rows go last, in the server's order; a missing one leaves its place.
    await update(ordered(3, { active: ["gym:y", "hub:b", "hub:x", "hub:a"] }));
    expect(active()).toEqual(["hub:a", "hub:b", "gym:y", "hub:x"]);
  });

  it("moves a row between tiers at once and to the end on its return", async () => {
    const { active, update, result } = await follow(
      ordered(1, { active: ["hub:a", "hub:b"], needsAttention: ["gym:q"] }),
    );
    await update(
      ordered(2, { active: ["hub:b"], needsAttention: ["hub:a", "gym:q"] }),
    );
    expect(active()).toEqual(["hub:b"]);
    expect(keys(result.current.snapshot?.needsAttention)).toEqual([
      "gym:q",
      "hub:a",
    ]);
    await update(
      ordered(3, { active: ["hub:a", "hub:b"], needsAttention: ["gym:q"] }),
    );
    expect(active()).toEqual(["hub:b", "hub:a"]);
  });

  it("keeps the order across a reconnect", async () => {
    vi.useFakeTimers();
    const { active } = await follow(ordered(7, { active: ["hub:a", "gym:b"] }));
    await act(async () => streams[0]?.end({ kind: "closed" }));
    await act(async () => vi.advanceTimersByTime(1000));
    // The hub restarted, so its revisions start over.
    act(() =>
      streams[1]?.handlers.onSnapshot(
        ordered(1, { active: ["gym:b", "hub:a"] }),
      ),
    );
    expect(active()).toEqual(["hub:a", "gym:b"]);
  });

  it("takes the server's order when Fleet is entered from Local", async () => {
    api.getFleetInbox.mockResolvedValueOnce(
      ordered(1, { active: ["hub:a", "gym:b"] }),
    );
    const { result, rerender } = renderHook(
      ({ mode }: { mode: "probe" | "live" }) => useFleetInbox(mode),
      { initialProps: { mode: "probe" } },
    );
    await waitFor(() => expect(result.current.snapshot).not.toBeNull());
    rerender({ mode: "live" });
    act(() =>
      streams[0]?.handlers.onSnapshot(
        ordered(2, { active: ["gym:b", "hub:a"] }),
      ),
    );
    expect(keys(result.current.snapshot?.active)).toEqual(["gym:b", "hub:a"]);
  });

  it("takes the server's order on a return that outruns the probe", async () => {
    const { result, rerender } = renderHook(
      ({ mode }: { mode: "probe" | "live" }) => useFleetInbox(mode),
      { initialProps: { mode: "live" } },
    );
    act(() =>
      streams[0]?.handlers.onSnapshot(
        ordered(1, { active: ["hub:a", "gym:b"] }),
      ),
    );
    const version = result.current.orderVersion;
    pendingRead();
    rerender({ mode: "probe" });
    rerender({ mode: "live" });
    act(() =>
      streams[1]?.handlers.onSnapshot(
        ordered(2, { active: ["gym:b", "hub:a"] }),
      ),
    );
    expect(keys(result.current.snapshot?.active)).toEqual(["gym:b", "hub:a"]);
    expect(result.current.orderVersion).toBeGreaterThan(version);
  });

  it("starts over for another server", async () => {
    const { active, rerender, result } = await follow(
      ordered(1, { active: ["hub:a", "gym:b"] }),
    );
    server.sourceKey = "host:second";
    rerender();
    expect(result.current.snapshot).toBeNull();
    act(() =>
      streams[1]?.handlers.onSnapshot(
        ordered(1, { active: ["gym:b", "hub:a"] }),
      ),
    );
    expect(active()).toEqual(["gym:b", "hub:a"]);
  });

  it("re-sorts to the server's order on refresh, then keeps that", async () => {
    const { active, update, result } = await follow(
      ordered(1, { active: ["hub:a", "hub:b", "hub:c"] }),
    );
    await update(ordered(2, { active: ["hub:c", "hub:b", "hub:a"] }));
    expect(active()).toEqual(["hub:a", "hub:b", "hub:c"]);

    const answer = pendingRead();
    act(() => void result.current.refresh());
    expect(result.current.refreshing).toBe(true);
    await act(async () =>
      answer(ordered(2, { active: ["hub:c", "hub:b", "hub:a"] })),
    );
    expect(result.current.refreshing).toBe(false);
    expect(active()).toEqual(["hub:c", "hub:b", "hub:a"]);

    await update(ordered(3, { active: ["hub:a", "hub:b", "hub:c"] }));
    expect(active()).toEqual(["hub:c", "hub:b", "hub:a"]);
  });

  it("answers a refresh during a read with a read of its own", async () => {
    const { active, result } = await follow(
      ordered(1, { active: ["hub:a", "hub:b"] }),
    );
    const live = pendingRead();
    const refreshed = pendingRead();
    act(() => streams[0]?.handlers.onUpdated(2));
    act(() => void result.current.refresh());
    await act(async () => live(ordered(2, { active: ["hub:b", "hub:a"] })));
    expect(active()).toEqual(["hub:a", "hub:b"]);
    expect(result.current.refreshing).toBe(true);
    await act(async () =>
      refreshed(ordered(2, { active: ["hub:b", "hub:a"] })),
    );
    expect(active()).toEqual(["hub:b", "hub:a"]);
    expect(result.current.refreshing).toBe(false);
  });

  it("still reads for a refresh queued behind a read that fails", async () => {
    const { active, result } = await follow(
      ordered(1, { active: ["hub:a", "hub:b"] }),
    );
    let failLive!: (error: Error) => void;
    api.getFleetInbox.mockImplementationOnce(
      () => new Promise((_resolve, reject) => (failLive = reject)),
    );
    const refreshed = pendingRead();
    act(() => streams[0]?.handlers.onUpdated(2));
    act(() => void result.current.refresh());
    await act(async () => failLive(new Error("hub unreachable")));
    expect(api.getFleetInbox).toHaveBeenCalledTimes(2);
    expect(result.current.refreshing).toBe(true);
    expect(result.current.error).toBeNull();
    await act(async () =>
      refreshed(ordered(2, { active: ["hub:b", "hub:a"] })),
    );
    expect(active()).toEqual(["hub:b", "hub:a"]);
    expect(result.current.refreshing).toBe(false);
  });

  it("is refreshing until every overlapping refresh is answered", async () => {
    const { active, result } = await follow(ordered(1, { active: ["hub:a"] }));
    const first = pendingRead();
    const second = pendingRead();
    act(() => void result.current.refresh());
    act(() => void result.current.refresh());
    await act(async () => first(ordered(1, { active: ["hub:a", "hub:b"] })));
    expect(active()).toEqual(["hub:a", "hub:b"]);
    expect(result.current.refreshing).toBe(true);
    await act(async () => second(ordered(1, { active: ["hub:b", "hub:a"] })));
    expect(active()).toEqual(["hub:b", "hub:a"]);
    expect(result.current.refreshing).toBe(false);
  });

  it("ends a refresh that fails or whose server is left", async () => {
    const { active, result, rerender } = await follow(
      ordered(1, { active: ["hub:a"] }),
    );
    api.getFleetInbox.mockRejectedValueOnce(new Error("hub unreachable"));
    await act(async () => result.current.refresh());
    expect(result.current.refreshing).toBe(false);
    expect(result.current.error?.message).toBe("hub unreachable");
    expect(active()).toEqual(["hub:a"]);

    pendingRead();
    act(() => void result.current.refresh());
    expect(result.current.refreshing).toBe(true);
    server.sourceKey = "host:second";
    await act(async () => rerender());
    expect(result.current.refreshing).toBe(false);
  });
});

describe("useFleetInboxScope", () => {
  it("keeps following Fleet while server settings are read again", () => {
    const { result, rerender } = renderHook(() => useFleetInboxScope(true));
    act(() => streams[0]?.handlers.onSnapshot(snapshot(4)));
    server.settingsLoading = true;
    rerender();
    expect(result.current).toMatchObject({ offered: true, active: true });
    expect(streams[0]?.signal.aborted).toBe(false);
    server.settingsLoading = false;
    rerender();
    expect(result.current.fleet.snapshot?.revision).toBe(4);
    expect(streams).toHaveLength(1);
  });

  it("asks an unsupporting server nothing", () => {
    server.capabilities = [];
    const { result } = renderHook(() => useFleetInboxScope(true));
    expect(result.current).toMatchObject({ offered: false, active: false });
    expect(api.getFleetInbox).not.toHaveBeenCalled();
    expect(api.subscribeFleetEvents).not.toHaveBeenCalled();
  });

  it("asks nothing for a limited user", async () => {
    server.username = "guest";
    const { result } = renderHook(() => useFleetInboxScope(true));
    await waitFor(() => expect(getActingPrincipal).toHaveBeenCalled());
    await act(async () => {});
    expect(result.current.offered).toBe(false);
    expect(api.getFleetInbox).not.toHaveBeenCalled();
    expect(api.subscribeFleetEvents).not.toHaveBeenCalled();
  });

  it("offers Fleet from Local only once a server is paired", async () => {
    api.getFleetInbox.mockResolvedValueOnce(snapshot(1, [host("hub")]));
    const alone = renderHook(() => useFleetInboxScope(false));
    await waitFor(() => expect(alone.result.current.fleet.loading).toBe(false));
    expect(alone.result.current).toMatchObject({
      offered: false,
      active: false,
    });
    alone.unmount();

    api.getFleetInbox.mockResolvedValueOnce(snapshot(1));
    const paired = renderHook(() => useFleetInboxScope(false));
    await waitFor(() => expect(paired.result.current.offered).toBe(true));
    expect(paired.result.current.active).toBe(false);
    // Local reads once and follows nothing.
    expect(api.getFleetInbox).toHaveBeenCalledTimes(2);
    expect(api.subscribeFleetEvents).not.toHaveBeenCalled();
  });

  it("stays Local, without an error, when the server refuses", async () => {
    api.getFleetInbox.mockRejectedValueOnce(
      Object.assign(new Error("Authenticated owner required"), { status: 403 }),
    );
    const { result } = renderHook(() => useFleetInboxScope(false));
    await waitFor(() => expect(result.current.fleet.unavailable).toBe(true));
    expect(result.current).toMatchObject({ offered: false, active: false });
    expect(result.current.fleet.error).toBeNull();
  });

  it("asks nothing on an open localhost server without owner auth", () => {
    server.auth = {
      isLoading: false,
      isAuthenticated: true,
      authEnabled: false,
      authDisabledByEnv: false,
      hasDesktopToken: false,
    };
    const { result } = renderHook(() => useFleetInboxScope(false));
    expect(result.current).toMatchObject({ offered: false, active: false });
    expect(api.getFleetInbox).not.toHaveBeenCalled();
    expect(api.subscribeFleetEvents).not.toHaveBeenCalled();
  });

  it("probes in remote client mode even without a local AuthProvider", async () => {
    server.remoteClient = true;
    server.auth = null;
    api.getFleetInbox.mockResolvedValueOnce(snapshot(1));
    const { result } = renderHook(() => useFleetInboxScope(false));
    await waitFor(() => expect(result.current.offered).toBe(true));
    expect(api.getFleetInbox).toHaveBeenCalledTimes(1);
  });

  it("falls back to Local when a requested Fleet scope is refused", async () => {
    const { result } = renderHook(() => useFleetInboxScope(true));
    // Requested explicitly: offered before any host count is known.
    expect(result.current).toMatchObject({ offered: true, active: true });
    await act(async () => streams[0]?.end({ kind: "forbidden" }));
    expect(result.current).toMatchObject({ offered: false, active: false });
  });
});
