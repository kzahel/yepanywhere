// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RelayMuxCircuitOpenError } from "../connection/RelayMuxPool";
import type { SecureConnection } from "../connection/SecureConnection";
import type { RelaySocketFactory } from "../connection/secureConnectionTypes";
import type { SavedHost } from "../hostStorage";
import {
  type MultiHostWorkspaceConnection,
  type MultiHostWorkspaceConnectorOptions,
  MultiHostWorkspaceController,
  type MultiHostWorkspaceSnapshot,
} from "../multiHostWorkspace";
import { retainBackgroundInbox } from "../multiHostWorkspaceInbox";
import type { MultiHostWorkspacePreferences } from "../multiHostWorkspacePreference";
import { MultiHostSignInRequiredError } from "../savedHostConnection";
import { resetServerSettingsForTests } from "../serverSettingsQuery";
import { resolveSourceKeyForSavedHost } from "../sourceIdentity";
import { createSourceRuntimeRegistry } from "../sourceRuntime";
import type { YaSourceRuntime } from "../sourceRuntimeTypes";
import { FakeSourceTransport } from "../transport";

let run = 0;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function savedHost(name: string, session = true): SavedHost {
  const id = `${name}-${run}`;
  return {
    id,
    displayName: name.toUpperCase(),
    mode: "relay",
    relayUrl: "wss://relay.test/ws",
    relayUsername: id,
    srpUsername: id,
    session: session
      ? {
          wsUrl: "wss://relay.test/ws",
          username: id,
          sessionId: `session-${id}`,
          sessionKey: "key",
          resumeProtocolVersion: 3,
        }
      : undefined,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

type Outcome =
  | { kind: "ok"; icon?: string }
  | { kind: "fail"; error: unknown }
  | { kind: "pending"; gate: ReturnType<typeof deferred<void>>; icon?: string };

interface HarnessOptions {
  retainInbox?: (runtime: YaSourceRuntime) => () => void;
  reconnectOfflineAfterMs?: number;
}

/** Real source runtimes over fake transports; only the socket/SRP hop is faked. */
function createHarness(
  initialHosts: SavedHost[],
  harnessOptions: HarnessOptions = {},
) {
  let hosts = initialHosts;
  let preferences: MultiHostWorkspacePreferences = {
    enabled: false,
    hostIds: null,
  };
  const enabledListeners = new Set<() => void>();
  const hostIdListeners = new Set<() => void>();
  const hostListeners = new Set<() => void>();
  const inboxReleases = new Map<string, ReturnType<typeof vi.fn>>();
  const socketFactories = new Map<string, RelaySocketFactory>();
  const inboxFetches = new Map<string, number>();
  const registry = createSourceRuntimeRegistry();
  const outcomes = new Map<string, Outcome>();
  const transports = new Map<string, FakeSourceTransport>();
  const connections = new Map<
    string,
    { close: ReturnType<typeof vi.fn>; dispose: ReturnType<typeof vi.fn> }
  >();
  const pool = {
    setHosts: vi.fn(),
    createSocketFactory: vi.fn(() => vi.fn()),
    dispose: vi.fn(),
  };
  const createSocketPool = vi.fn(() => pool);
  const subscribeHosts = vi.fn((listener: () => void) => {
    hostListeners.add(listener);
    return () => hostListeners.delete(listener);
  });
  const subscribeEnabled = vi.fn((listener: () => void) => {
    enabledListeners.add(listener);
    return () => enabledListeners.delete(listener);
  });
  const subscribeHostIds = vi.fn((listener: () => void) => {
    hostIdListeners.add(listener);
    return () => hostIdListeners.delete(listener);
  });

  const connector = vi.fn(
    async (
      host: SavedHost,
      options: MultiHostWorkspaceConnectorOptions,
    ): Promise<MultiHostWorkspaceConnection> => {
      socketFactories.set(host.id, options.openRelaySocket);
      const outcome = outcomes.get(host.id) ?? { kind: "ok" };
      if (outcome.kind === "fail") throw outcome.error;
      if (outcome.kind === "pending") await outcome.gate.promise;
      const icon = outcome.icon;
      const sourceKey = resolveSourceKeyForSavedHost(host);
      const transport = new FakeSourceTransport({
        kind: "secure",
        fetch: async <T>(path: string) => {
          if (path === "/settings") {
            return { settings: icon ? { hostIdentity: { icon } } : {} } as T;
          }
          if (path === "/version") return { capabilities: [] } as T;
          const fetches = (inboxFetches.get(host.id) ?? 0) + 1;
          inboxFetches.set(host.id, fetches);
          return {
            // Later reads see a session that started waiting for input.
            needsAttention: fetches > 1 ? [inboxRow(`waiting-${host.id}`)] : [],
            active: [],
            recentActivity: [],
            unread8h: [],
            unread24h: [],
          } as T;
        },
      });
      transports.set(host.id, transport);
      registry.registerSourceTransport(sourceKey, {
        kind: "custom",
        createTransport: () => transport,
      });
      const runtime = registry.getOrCreateSourceRuntime(sourceKey);
      const close = vi.fn();
      const dispose = vi.fn(() => registry.disposeSource(sourceKey));
      connections.set(host.id, { close, dispose });
      return {
        connection: { close } as unknown as SecureConnection,
        runtime,
        sourceKey,
        dispose,
      };
    },
  );

  const controller = new MultiHostWorkspaceController({
    connector,
    createSocketPool,
    loadHosts: () => hosts,
    subscribeHosts,
    readPreferences: () => preferences,
    subscribeEnabled,
    subscribeHostIds,
    writeHostIds: (hostIds) => {
      preferences = { ...preferences, hostIds };
      for (const listener of [...hostIdListeners]) listener();
    },
    retainInbox:
      harnessOptions.retainInbox ??
      ((runtime) => {
        const release = vi.fn();
        inboxReleases.set(runtime.sourceKey, release);
        return release;
      }),
    reconnectOfflineAfterMs: harnessOptions.reconnectOfflineAfterMs,
  });

  return {
    controller,
    connector,
    connections,
    createSocketPool,
    hostListeners,
    inboxReleases,
    outcomes,
    pool,
    socketFactories,
    subscribeEnabled,
    subscribeHostIds,
    subscribeHosts,
    transports,
    setPreferences(next: Partial<MultiHostWorkspacePreferences>) {
      preferences = { ...preferences, ...next };
      for (const listener of [...enabledListeners, ...hostIdListeners]) {
        listener();
      }
    },
    /** Change saved records without the write notification arriving yet. */
    replaceHostsSilently(next: SavedHost[]) {
      hosts = next;
    },
    async writeHosts(next: SavedHost[]) {
      hosts = next;
      for (const listener of [...hostListeners]) listener();
      await Promise.resolve();
    },
    activitySubscriptions(hostId: string) {
      return (
        transports.get(hostId)?.getSubscriptions("activity") ?? []
      ).filter((record) => !record.closed).length;
    },
  };
}

function inboxRow(sessionId: string) {
  return {
    sessionId,
    projectId: "project",
    projectName: "Project",
    sessionTitle: "Waiting",
    updatedAt: "2026-12-06T00:00:00.000Z",
    pendingInputType: "tool-approval",
  };
}

function withSession(host: SavedHost, sessionId: string | null): SavedHost {
  return {
    ...host,
    session:
      sessionId === null
        ? undefined
        : { ...host.session!, sessionId, sessionKey: `key-${sessionId}` },
  };
}

function statuses(snapshot: MultiHostWorkspaceSnapshot) {
  return snapshot.hosts.map((host) => [host.displayName, host.status]);
}

const cleanups: Array<() => void> = [];
beforeEach(() => {
  // Unique ids keep the process-wide summary and activity stores per test.
  run += 1;
});
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  resetServerSettingsForTests();
});

function mount(harness: ReturnType<typeof createHarness>) {
  const unmount = harness.controller.mount();
  cleanups.push(unmount);
  return unmount;
}

describe("MultiHostWorkspaceController", () => {
  it("stays inert while the opt-in is off", () => {
    const harness = createHarness([savedHost("alpha"), savedHost("beta")]);
    mount(harness);

    expect(harness.controller.getSnapshot()).toMatchObject({
      enabled: false,
      hosts: [],
    });
    expect(harness.controller.servesHost(savedHost("alpha").id)).toBe(false);
    expect(harness.connector).not.toHaveBeenCalled();
    expect(harness.createSocketPool).not.toHaveBeenCalled();
    // Only the opt-in itself is observed while off.
    expect(harness.subscribeEnabled).toHaveBeenCalledOnce();
    expect(harness.subscribeHostIds).not.toHaveBeenCalled();
    expect(harness.subscribeHosts).not.toHaveBeenCalled();
  });

  it("connects checked hosts, warms identity and disposes everything when turned off", async () => {
    const alpha = savedHost("alpha");
    const beta = savedHost("beta");
    const unsaved = savedHost("unsaved", false);
    const harness = createHarness([alpha, unsaved, beta]);
    harness.outcomes.set(alpha.id, { kind: "ok", icon: "💻" });
    mount(harness);

    harness.setPreferences({ enabled: true });
    await vi.waitFor(() =>
      expect(harness.controller.getSnapshot().connectedCount).toBe(2),
    );
    await vi.waitFor(() =>
      expect(harness.controller.getSnapshot().hosts[0]?.hostIdentity).toEqual({
        icon: "💻",
      }),
    );
    const snapshot = harness.controller.getSnapshot();
    // The default selection skips hosts without a stored session.
    expect(statuses(snapshot)).toEqual([
      ["ALPHA", "connected"],
      ["BETA", "connected"],
    ]);
    expect(snapshot.hosts[1]?.hostIdentity).toBeNull();
    expect(snapshot.availableHosts.map((host) => host.checked)).toEqual([
      true,
      false,
      true,
    ]);
    expect(harness.activitySubscriptions(alpha.id)).toBe(1);
    expect(harness.createSocketPool).toHaveBeenCalledOnce();
    expect(harness.pool.setHosts).toHaveBeenLastCalledWith([alpha, beta]);

    harness.setPreferences({ enabled: false });

    expect(harness.controller.getSnapshot()).toMatchObject({
      enabled: false,
      hosts: [],
    });
    expect(harness.connections.get(alpha.id)?.dispose).toHaveBeenCalledOnce();
    expect(harness.connections.get(beta.id)?.dispose).toHaveBeenCalledOnce();
    expect(harness.activitySubscriptions(alpha.id)).toBe(0);
    expect(harness.pool.dispose).toHaveBeenCalledOnce();
    expect(harness.hostListeners.size).toBe(0);
    expect(
      harness.inboxReleases.get(resolveSourceKeyForSavedHost(alpha)),
    ).toHaveBeenCalledOnce();
  });

  it("isolates offline and sign-in-required hosts from healthy peers", async () => {
    const healthy = savedHost("healthy");
    const offline = savedHost("offline");
    const expired = savedHost("expired");
    const harness = createHarness([healthy, offline, expired]);
    harness.outcomes.set(offline.id, {
      kind: "fail",
      error: new Error("server_offline"),
    });
    harness.outcomes.set(expired.id, {
      kind: "fail",
      error: new MultiHostSignInRequiredError("Session expired"),
    });
    mount(harness);
    harness.setPreferences({ enabled: true });

    await vi.waitFor(() =>
      expect(statuses(harness.controller.getSnapshot())).toEqual([
        ["HEALTHY", "connected"],
        ["OFFLINE", "offline"],
        ["EXPIRED", "sign-in-required"],
      ]),
    );
    await expect(
      harness.controller.acquireHostConnection(expired.id),
    ).rejects.toBeInstanceOf(MultiHostSignInRequiredError);

    // A later drop of the healthy host does not disturb the others.
    harness.transports.get(healthy.id)?.setState("disconnected");
    await vi.waitFor(() =>
      expect(harness.controller.getSnapshot().hosts[0]?.status).toBe("offline"),
    );
    expect(harness.connections.get(healthy.id)?.dispose).toHaveBeenCalledOnce();

    harness.outcomes.set(offline.id, { kind: "ok" });
    harness.controller.retryAllOffline();
    await vi.waitFor(() =>
      expect(statuses(harness.controller.getSnapshot())).toEqual([
        ["HEALTHY", "connected"],
        ["OFFLINE", "connected"],
        ["EXPIRED", "sign-in-required"],
      ]),
    );
  });

  it("reads a host that keeps reconnecting as Offline until it recovers or is retried", async () => {
    const stuck = savedHost("stuck");
    const peer = savedHost("peer");
    const harness = createHarness([stuck, peer], {
      reconnectOfflineAfterMs: 20,
    });
    mount(harness);
    harness.setPreferences({ enabled: true });
    await vi.waitFor(() =>
      expect(statuses(harness.controller.getSnapshot())).toEqual([
        ["STUCK", "connected"],
        ["PEER", "connected"],
      ]),
    );
    const transport = harness.transports.get(stuck.id)!;
    const first = harness.connections.get(stuck.id)!;
    const stuckStatus = () => harness.controller.getSnapshot().hosts[0]?.status;

    // A brief reconnect stays Connecting and never reaches Offline.
    transport.setState("reconnecting");
    expect(stuckStatus()).toBe("connecting");
    transport.setState("ready");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(stuckStatus()).toBe("connected");

    // Outlasting the grace reads Offline while the reconnect continues.
    transport.setState("reconnecting");
    await vi.waitFor(() => expect(stuckStatus()).toBe("offline"));
    expect(harness.controller.getSnapshot().offlineCount).toBe(1);
    expect(harness.controller.getSnapshot().hosts[1]?.status).toBe("connected");
    expect(first.dispose).not.toHaveBeenCalled();
    transport.setState("ready");
    await vi.waitFor(() => expect(stuckStatus()).toBe("connected"));

    // Retry replaces a connection stuck reconnecting with a fresh dial.
    transport.setState("reconnecting");
    await vi.waitFor(() => expect(stuckStatus()).toBe("offline"));
    harness.controller.retryHost(stuck.id);
    await vi.waitFor(() => expect(stuckStatus()).toBe("connected"));
    expect(first.dispose).toHaveBeenCalledOnce();
    expect(
      harness.connector.mock.calls.filter(([host]) => host.id === stuck.id),
    ).toHaveLength(2);
  });

  it("keeps a borrowed host reconnecting after its lease is released past the grace", async () => {
    const stuck = savedHost("stuck");
    const harness = createHarness([stuck], { reconnectOfflineAfterMs: 20 });
    mount(harness);
    harness.setPreferences({ enabled: true });
    await vi.waitFor(() =>
      expect(statuses(harness.controller.getSnapshot())).toEqual([
        ["STUCK", "connected"],
      ]),
    );
    const transport = harness.transports.get(stuck.id)!;
    const connection = harness.connections.get(stuck.id)!;
    const stuckStatus = () => harness.controller.getSnapshot().hosts[0]?.status;
    const lease = harness.controller.borrowHostConnection(stuck.id);
    expect(lease).not.toBeNull();

    transport.setState("reconnecting");
    await vi.waitFor(() => expect(stuckStatus()).toBe("offline"));
    // The route leaves for a healthy peer while the host is still retrying.
    lease!.release();
    expect(connection.dispose).not.toHaveBeenCalled();
    expect(harness.controller.getSnapshot().hosts[0]?.borrowed).toBe(false);

    // Its background reconnect still brings it back, on the same connection.
    transport.setState("ready");
    await vi.waitFor(() => expect(stuckStatus()).toBe("connected"));
    expect(connection.dispose).not.toHaveBeenCalled();
    expect(
      harness.connector.mock.calls.filter(([host]) => host.id === stuck.id),
    ).toHaveLength(1);
  });

  it.each([
    ["offline", "server_offline"],
    ["error", "circuit_limit"],
  ] as const)(
    "follows a borrowed connection that recovers after Retry ends %s",
    async (failed, reason) => {
      const stuck = savedHost("stuck");
      const harness = createHarness([stuck], { reconnectOfflineAfterMs: 20 });
      mount(harness);
      harness.setPreferences({ enabled: true });
      const stuckHost = () => harness.controller.getSnapshot().hosts[0];
      await vi.waitFor(() => expect(stuckHost()?.status).toBe("connected"));
      const transport = harness.transports.get(stuck.id)!;
      const connection = harness.connections.get(stuck.id)!;
      const lease = harness.controller.borrowHostConnection(stuck.id);
      expect(lease).not.toBeNull();
      transport.setState("reconnecting");
      await vi.waitFor(() => expect(stuckHost()?.status).toBe("offline"));

      harness.outcomes.set(stuck.id, {
        kind: "fail",
        error: new RelayMuxCircuitOpenError(reason),
      });
      harness.controller.retryHost(stuck.id);
      expect(stuckHost()?.status).toBe("connecting");
      await vi.waitFor(() => expect(stuckHost()?.status).toBe(failed));

      // The route's connection still retries, and the host recovers with it.
      transport.setState("ready");
      await vi.waitFor(() => expect(stuckHost()?.status).toBe("connected"));
      expect(stuckHost()?.runtime).toBe(lease!.runtime);
      expect(harness.activitySubscriptions(stuck.id)).toBe(1);
      expect(harness.connector).toHaveBeenCalledTimes(2);
      expect(connection.dispose).not.toHaveBeenCalled();
      lease!.release();
      expect(connection.dispose).not.toHaveBeenCalled();
    },
  );

  it.each(["before", "during"] as const)(
    "restores the socket kind a borrowed connection opened %s a failed Retry",
    async (opened) => {
      const stuck = savedHost("stuck");
      const harness = createHarness([stuck], { reconnectOfflineAfterMs: 20 });
      mount(harness);
      harness.setPreferences({ enabled: true });
      const stuckHost = () => harness.controller.getSnapshot().hosts[0];
      await vi.waitFor(() => expect(stuckHost()?.status).toBe("connected"));
      const transport = harness.transports.get(stuck.id)!;
      const openSocket = harness.socketFactories.get(stuck.id)!;
      const lease = harness.controller.borrowHostConnection(stuck.id);
      const open = () =>
        openSocket({
          relayUrl: stuck.relayUrl!,
          relayUsername: stuck.relayUsername!,
        });
      if (opened === "before") await open();
      transport.setState("reconnecting");
      await vi.waitFor(() => expect(stuckHost()?.status).toBe("offline"));

      const gate = deferred<void>();
      harness.outcomes.set(stuck.id, { kind: "pending", gate });
      harness.controller.retryHost(stuck.id);
      expect(stuckHost()).toMatchObject({
        status: "connecting",
        transportKind: null,
      });
      // The route's own connection recovers before the fresh dial gives up.
      if (opened === "during") await open();
      transport.setState("ready");
      gate.reject(new RelayMuxCircuitOpenError("server_offline"));
      await vi.waitFor(() =>
        expect(stuckHost()).toMatchObject({
          status: "connected",
          transportKind: "ws",
        }),
      );
      expect(harness.controller.getSnapshot().sockets.legacySocketCount).toBe(
        1,
      );
      lease!.release();
    },
  );

  it("leaves a borrowed connection retired when Retry finds its sign-in refused", async () => {
    const stuck = savedHost("stuck");
    const harness = createHarness([stuck], { reconnectOfflineAfterMs: 20 });
    mount(harness);
    harness.setPreferences({ enabled: true });
    const status = () => harness.controller.getSnapshot().hosts[0]?.status;
    await vi.waitFor(() => expect(status()).toBe("connected"));
    const transport = harness.transports.get(stuck.id)!;
    const connection = harness.connections.get(stuck.id)!;
    const lease = harness.controller.borrowHostConnection(stuck.id);
    transport.setState("reconnecting");
    await vi.waitFor(() => expect(status()).toBe("offline"));

    harness.outcomes.set(stuck.id, {
      kind: "fail",
      error: new MultiHostSignInRequiredError("refused"),
    });
    harness.controller.retryHost(stuck.id);
    await vi.waitFor(() => expect(status()).toBe("sign-in-required"));
    transport.setState("ready");
    expect(status()).toBe("sign-in-required");
    lease!.release();
    expect(connection.dispose).toHaveBeenCalledOnce();
  });

  it("unchecks one host immediately, but defers a borrowed host until release", async () => {
    const alpha = savedHost("alpha");
    const beta = savedHost("beta");
    const gamma = savedHost("gamma");
    const harness = createHarness([alpha, beta, gamma]);
    mount(harness);
    harness.setPreferences({ enabled: true });
    await vi.waitFor(() =>
      expect(harness.controller.getSnapshot().connectedCount).toBe(3),
    );

    harness.controller.setHostEnabled(alpha.id, false);
    expect(harness.connections.get(alpha.id)?.dispose).toHaveBeenCalledOnce();
    expect(statuses(harness.controller.getSnapshot())).toEqual([
      ["BETA", "connected"],
      ["GAMMA", "connected"],
    ]);

    const lease = harness.controller.borrowHostConnection(beta.id);
    expect(lease?.sourceKey).toBe(resolveSourceKeyForSavedHost(beta));
    expect(harness.controller.getSnapshot().hosts[0]?.borrowed).toBe(true);
    harness.controller.setHostEnabled(beta.id, false);
    expect(harness.controller.getSnapshot().hosts.map((h) => h.hostId)).toEqual(
      [gamma.id],
    );
    expect(harness.connections.get(beta.id)?.dispose).not.toHaveBeenCalled();
    expect(harness.connections.get(beta.id)?.close).not.toHaveBeenCalled();
    // The route keeps its connection; the workspace's own background work on
    // the deselected host stops at once.
    expect(harness.activitySubscriptions(beta.id)).toBe(0);
    expect(
      harness.inboxReleases.get(resolveSourceKeyForSavedHost(beta)),
    ).toHaveBeenCalledOnce();

    lease?.release();
    lease?.release();
    expect(harness.connections.get(beta.id)?.dispose).toHaveBeenCalledOnce();
    expect(harness.connections.get(gamma.id)?.dispose).not.toHaveBeenCalled();
    expect(harness.controller.getSnapshot().connectedCount).toBe(1);
  });

  it("waits for an in-flight connect and never closes a released lease", async () => {
    const alpha = savedHost("alpha");
    const harness = createHarness([alpha]);
    const gate = deferred<void>();
    harness.outcomes.set(alpha.id, { kind: "pending", gate });
    mount(harness);
    harness.setPreferences({ enabled: true });

    expect(harness.controller.servesHost(alpha.id)).toBe(true);
    expect(harness.controller.borrowHostConnection(alpha.id)).toBeNull();
    const acquiring = harness.controller.acquireHostConnection(alpha.id);
    gate.resolve();
    const lease = await acquiring;

    expect(harness.connector).toHaveBeenCalledOnce();
    lease.release();
    expect(harness.connections.get(alpha.id)?.close).not.toHaveBeenCalled();
    expect(harness.connections.get(alpha.id)?.dispose).not.toHaveBeenCalled();
    expect(harness.controller.getWarmConnection(alpha.id)?.connection).toBe(
      lease.connection,
    );
  });

  it("reconciles saved-host writes without reconnecting healthy hosts", async () => {
    const alpha = savedHost("alpha");
    const expired = savedHost("expired", false);
    const harness = createHarness([alpha, expired]);
    mount(harness);
    harness.setPreferences({ enabled: true, hostIds: [alpha.id, expired.id] });
    await vi.waitFor(() =>
      expect(statuses(harness.controller.getSnapshot())).toEqual([
        ["ALPHA", "connected"],
        ["EXPIRED", "sign-in-required"],
      ]),
    );
    expect(harness.connector).toHaveBeenCalledOnce();

    // Re-authenticating one host and adding another leaves alpha untouched.
    const reauthed = savedHost("expired");
    const added = savedHost("added");
    await harness.writeHosts([alpha, reauthed, added]);
    harness.controller.setHostEnabled(added.id, true);
    await vi.waitFor(() =>
      expect(harness.controller.getSnapshot().connectedCount).toBe(3),
    );
    expect(harness.connector).toHaveBeenCalledTimes(3);
    expect(harness.connections.get(alpha.id)?.dispose).not.toHaveBeenCalled();

    // Removing a saved host releases only that host.
    await harness.writeHosts([alpha, added]);
    expect(
      harness.connections.get(reauthed.id)?.dispose,
    ).toHaveBeenCalledOnce();
    expect(statuses(harness.controller.getSnapshot())).toEqual([
      ["ALPHA", "connected"],
      ["ADDED", "connected"],
    ]);
    expect(harness.connector).toHaveBeenCalledTimes(3);
  });

  it("closes a reconnect socket that opens after its host was disposed", async () => {
    const alpha = savedHost("alpha");
    const harness = createHarness([alpha]);
    const late = deferred<WebSocket>();
    let openingSignal: AbortSignal | undefined;
    harness.pool.createSocketFactory.mockImplementation(() =>
      vi.fn((options: { signal?: AbortSignal }) => {
        openingSignal = options.signal;
        return late.promise;
      }),
    );
    mount(harness);
    harness.setPreferences({ enabled: true });
    await vi.waitFor(() =>
      expect(harness.controller.getSnapshot().connectedCount).toBe(1),
    );

    // A relay reconnect is still opening when the host is turned off.
    const reconnect = harness.socketFactories.get(alpha.id)!({
      relayUrl: alpha.relayUrl!,
      relayUsername: alpha.relayUsername!,
    });
    harness.controller.setHostEnabled(alpha.id, false);
    expect(openingSignal?.aborted).toBe(true);
    const socket = { close: vi.fn() } as unknown as WebSocket;
    late.resolve(socket);

    await expect(reconnect).rejects.toMatchObject({ name: "AbortError" });
    expect(socket.close).toHaveBeenCalledOnce();
  });

  it("keeps a fresh sign-in over the old pooled session and ignores the stale rejection", async () => {
    const original = withSession(savedHost("alpha"), "old");
    const harness = createHarness([original]);
    const stale = deferred<void>();
    harness.outcomes.set(original.id, { kind: "pending", gate: stale });
    mount(harness);
    harness.setPreferences({ enabled: true });
    const acquiring = harness.controller.acquireHostConnection(original.id);

    // The user signs in again while the old session is still resuming.
    harness.outcomes.set(original.id, { kind: "ok" });
    const signedIn = withSession(original, "fresh");
    await harness.writeHosts([signedIn]);
    const lease = await acquiring;
    expect(harness.connector).toHaveBeenLastCalledWith(
      signedIn,
      expect.anything(),
    );
    stale.reject(new MultiHostSignInRequiredError("Old session rejected"));
    await Promise.resolve();
    expect(statuses(harness.controller.getSnapshot())).toEqual([
      ["ALPHA", "connected"],
    ]);

    // Before the next write notification lands, the pool already refuses to
    // lend the connection that no longer holds the saved credential.
    const newer = withSession(original, "newer");
    harness.replaceHostsSilently([newer]);
    expect(harness.controller.borrowHostConnection(original.id)).toBeNull();
    harness.outcomes.set(original.id, {
      kind: "pending",
      gate: deferred<void>(),
    });
    await harness.writeHosts([newer]);
    // The route borrowing the replaced connection keeps it until release.
    expect(lease.connection.close).not.toHaveBeenCalled();
    const replaced = harness.connector.mock.results[1]
      ?.value as Promise<MultiHostWorkspaceConnection>;
    const replacedDispose = (await replaced).dispose;
    expect(replacedDispose).not.toHaveBeenCalled();
    expect(harness.controller.getSnapshot().hosts[0]?.borrowed).toBe(true);
    lease.release();
    expect(replacedDispose).toHaveBeenCalledOnce();
  });

  it.each([
    ["default", null],
    ["explicit", "explicit"],
  ] as const)(
    "keeps the typed auth rejection when the %s selection sees the session retired first",
    async (_name, selection) => {
      const alpha = savedHost("alpha");
      const harness = createHarness([alpha]);
      const resume = deferred<void>();
      harness.outcomes.set(alpha.id, { kind: "pending", gate: resume });
      mount(harness);
      harness.setPreferences({
        enabled: true,
        hostIds: selection === null ? null : [alpha.id],
      });
      const acquiring = harness.controller.acquireHostConnection(alpha.id);

      // Retirement deletes the rejected session and notifies before the
      // rejection itself reaches the pool.
      await harness.writeHosts([withSession(alpha, null)]);
      const rejected = new MultiHostSignInRequiredError("Session expired");
      resume.reject(rejected);

      await expect(acquiring).rejects.toBe(rejected);
      expect(harness.controller.getSnapshot().hosts).toMatchObject([
        {
          hostId: alpha.id,
          status: "sign-in-required",
          errorMessage: "Session expired",
        },
      ]);
    },
  );

  it("abandons a waiter on abort without disturbing the connect", async () => {
    const alpha = savedHost("alpha");
    const harness = createHarness([alpha]);
    const gate = deferred<void>();
    harness.outcomes.set(alpha.id, { kind: "pending", gate });
    mount(harness);
    harness.setPreferences({ enabled: true });
    const navigation = new AbortController();
    const acquiring = harness.controller.acquireHostConnection(
      alpha.id,
      navigation.signal,
    );
    navigation.abort(new Error("navigated away"));
    await expect(acquiring).rejects.toThrow("navigated away");

    gate.resolve();
    await vi.waitFor(() =>
      expect(harness.controller.getSnapshot().connectedCount).toBe(1),
    );
    expect(harness.controller.getSnapshot().hosts[0]?.borrowed).toBe(false);
  });

  it("signs out of a host on logout without redialing it", async () => {
    const alpha = savedHost("alpha");
    const harness = createHarness([alpha]);
    mount(harness);
    harness.setPreferences({ enabled: true });
    const lease = await harness.controller.acquireHostConnection(alpha.id);

    harness.controller.evictHost(alpha.id);
    lease.release();
    await harness.writeHosts([alpha]);

    expect(harness.connections.get(alpha.id)?.dispose).toHaveBeenCalledOnce();
    expect(statuses(harness.controller.getSnapshot())).toEqual([
      ["ALPHA", "idle"],
    ]);
    expect(harness.connector).toHaveBeenCalledOnce();
  });

  it("keeps a background host's Inbox tiers live on its own activity", async () => {
    const alpha = savedHost("alpha");
    const harness = createHarness([alpha], {
      retainInbox: (runtime) =>
        retainBackgroundInbox(runtime, {
          getCurrentSourceKey: () =>
            resolveSourceKeyForSavedHost(savedHost("route")),
          subscribeCurrentSourceKey: () => () => {},
        }),
    });
    mount(harness);
    harness.setPreferences({ enabled: true });
    await vi.waitFor(() =>
      expect(harness.controller.getSnapshot().connectedCount).toBe(1),
    );
    const runtime = harness.controller.getSnapshot().hosts[0]!.runtime!;
    const transport = harness.transports.get(alpha.id)!;
    const [activity] = transport.getSubscriptions("activity");
    transport.openSubscription(activity!.id);
    expect(runtime.summary.getSnapshot().inbox.tiers.needsAttention).toEqual(
      [],
    );

    transport.emitSubscriptionEvent(activity!.id, "process-state-changed", {
      sessionId: `waiting-${alpha.id}`,
      projectId: "project",
    });

    await vi.waitFor(
      () =>
        expect(
          runtime.summary.getSnapshot().inbox.tiers.needsAttention,
        ).toEqual([`waiting-${alpha.id}`]),
      { timeout: 3000 },
    );
  });
});
