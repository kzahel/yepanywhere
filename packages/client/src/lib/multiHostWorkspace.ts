/**
 * Experimental multi-host workspace pool (docs/tactical/203).
 *
 * While the opt-in preference is on, the controller keeps one source runtime
 * per checked saved relay host warm: its activity stream, `/inbox` summary and
 * `/settings` host identity. All relay hosts share one `RelayMuxSocketPool`, so
 * up to five hosts on a capable relay travel over one `/mux` socket.
 *
 * Routes do not open a second connection for a host the workspace serves;
 * they borrow a lease. A lease release never closes the pooled connection,
 * and a host that is unchecked while borrowed stays open until its last
 * borrower releases it. With the preference off, the controller holds no
 * connection, runtime, socket pool, saved-host subscription or timer.
 */
import type { HostIdentity } from "@yep-anywhere/shared";
import {
  type ClientSummarySourceKey,
  getCurrentClientSummarySourceKey,
} from "./clientSummarySourceKey";
import { relayEndpoints } from "./connection/relayEndpoints";
import {
  isRelayMuxCircuitSocket,
  RelayMuxCircuitOpenError,
  RelayMuxSocketPool,
} from "./connection/RelayMuxPool";
import type { SecureConnection } from "./connection/SecureConnection";
import type { RelaySocketFactory } from "./connection/secureConnectionTypes";
import { loadSavedHosts, type SavedHost } from "./hostStorage";
import {
  type MultiHostWorkspacePreferences,
  readMultiHostWorkspacePreferences,
  selectMultiHostWorkspaceCandidates,
  selectMultiHostWorkspaceHosts,
  setMultiHostWorkspaceHostIds,
  subscribeMultiHostWorkspaceEnabled,
  subscribeMultiHostWorkspaceHostIds,
} from "./multiHostWorkspacePreference";
import { retainBackgroundInbox } from "./multiHostWorkspaceInbox";
import {
  connectSavedHost,
  isSavedHostSignInRequiredError,
  MultiHostSignInRequiredError,
} from "./savedHostConnection";
import { onSavedHostsWritten } from "./savedHostsWritten";
import {
  acceptServerSettingsSnapshot,
  getServerSettingsSnapshot,
  type ServerSettingsResponse,
  subscribeServerSettingsSnapshots,
} from "./serverSettingsQuery";
import { resolveSourceKeyForSavedHost } from "./sourceIdentity";
import {
  getSourceRuntimeRegistry,
  type SourceRuntimeRegistry,
} from "./sourceRuntime";
import type { YaSourceRuntime } from "./sourceRuntimeTypes";
import { SAVED_HOSTS_KEY } from "./storageKeys";
import { SecureSourceTransport } from "./transport";
import type { SourceTransport } from "./transport/types";

/** Relay mux V1 carries at most this many hosts per physical socket. */
const MULTI_HOST_WORKSPACE_MUX_SLOT_LIMIT = 5;

/**
 * How long a pooled host may stay reconnecting before it reads as Offline.
 * The transport keeps retrying a transient loss (a stopped server, a relay
 * that no longer sees the host) indefinitely and never reports it
 * disconnected, so without this a dead host would read Connecting forever,
 * with no Offline banner and no Retry. Its reconnect continues underneath,
 * so a host that comes back on its own returns to Connected.
 */
const MULTI_HOST_RECONNECT_OFFLINE_AFTER_MS = 10_000;

export type MultiHostWorkspaceHostStatus =
  | "idle"
  | "connecting"
  | "connected"
  | "offline"
  | "sign-in-required"
  | "error";

type MultiHostWorkspaceTransportKind = "mux" | "ws";

export interface MultiHostWorkspaceHostState {
  hostId: string;
  displayName: string;
  relayUsername: string;
  relayUrl: string;
  sourceKey: ClientSummarySourceKey;
  status: MultiHostWorkspaceHostStatus;
  errorMessage?: string;
  /** Server-owned marker learned on the current connection; never cached. */
  hostIdentity: HostIdentity | null;
  /** Installed while the pool holds a connection, including reconnects. */
  runtime: YaSourceRuntime | null;
  transportKind: MultiHostWorkspaceTransportKind | null;
  /** Whether a route currently uses this host's pooled connection. */
  borrowed: boolean;
}

export interface MultiHostWorkspaceAvailableHost {
  hostId: string;
  displayName: string;
  relayUsername: string;
  hasSession: boolean;
  checked: boolean;
}

interface MultiHostWorkspaceSocketSummary {
  /** Hosts whose connection rides a `/mux` circuit. */
  muxHostCount: number;
  /** Physical `/mux` sockets carrying those circuits. */
  muxSocketCount: number;
  /** Hosts on their own legacy `/ws` socket. */
  legacySocketCount: number;
  slotLimit: number;
}

export interface MultiHostWorkspaceSnapshot {
  enabled: boolean;
  /** Checked hosts in saved-host order. */
  hosts: readonly MultiHostWorkspaceHostState[];
  /** Every saved relay host the user may check. */
  availableHosts: readonly MultiHostWorkspaceAvailableHost[];
  connectedCount: number;
  offlineCount: number;
  signInRequiredCount: number;
  sockets: MultiHostWorkspaceSocketSummary;
}

export interface MultiHostWorkspaceWarmConnection {
  hostId: string;
  sourceKey: ClientSummarySourceKey;
  connection: SecureConnection;
  runtime: YaSourceRuntime;
}

/** A borrowed pooled connection. Releasing it never closes the connection. */
export interface MultiHostWorkspaceLease
  extends MultiHostWorkspaceWarmConnection {
  release(): void;
}

/** One pooled host connection, already attached to its source runtime. */
export interface MultiHostWorkspaceConnection {
  readonly connection: SecureConnection;
  readonly runtime: YaSourceRuntime;
  readonly sourceKey: ClientSummarySourceKey;
  dispose(): void;
}

export interface MultiHostWorkspaceConnectorOptions {
  signal: AbortSignal;
  openRelaySocket: RelaySocketFactory;
}

export type MultiHostWorkspaceConnector = (
  host: SavedHost,
  options: MultiHostWorkspaceConnectorOptions,
) => Promise<MultiHostWorkspaceConnection>;

export interface MultiHostWorkspaceSocketPool {
  setHosts(hosts: readonly SavedHost[]): void;
  createSocketFactory(host: SavedHost): RelaySocketFactory;
  dispose(): void;
}

export interface MultiHostWorkspaceControllerOptions {
  connector?: MultiHostWorkspaceConnector;
  createSocketPool?: () => MultiHostWorkspaceSocketPool;
  loadHosts?: () => readonly SavedHost[];
  subscribeHosts?: (listener: () => void) => () => void;
  readPreferences?: () => MultiHostWorkspacePreferences;
  /** The only subscription held while the opt-in is off. */
  subscribeEnabled?: (listener: () => void) => () => void;
  subscribeHostIds?: (listener: () => void) => () => void;
  writeHostIds?: (hostIds: readonly string[]) => void;
  /** Keeps a pooled host's Inbox tiers live while it is in the background. */
  retainInbox?: (runtime: YaSourceRuntime) => () => void;
  /** See {@link MULTI_HOST_RECONNECT_OFFLINE_AFTER_MS}. */
  reconnectOfflineAfterMs?: number;
}

type Listener = () => void;

interface LiveHost {
  /** The connection's lifetime; aborted when it is disposed. */
  attempt: AbortController;
  borrowers: number;
  connection: MultiHostWorkspaceConnection;
  /** Saved credential generation this connection resumed. */
  credential: string | null;
  disposed: boolean;
  /** Saved host this connection dialed. */
  host: SavedHost;
  identityLoaded: boolean;
  /** Pending switch to Offline while the transport keeps reconnecting. */
  offlineTimer: ReturnType<typeof setTimeout> | null;
  /** The reconnect outlasted its grace; the host reads Offline. */
  reconnectExpired: boolean;
  /** The workspace's own subscriptions; a borrowing route holds its own. */
  releases: Array<() => void>;
  /** How its latest socket reached the relay, including while retired. */
  transportKind: MultiHostWorkspaceTransportKind | null;
}

interface HostEntry {
  attempt: AbortController | null;
  checked: boolean;
  /** Credential generation of the current attempt or connection. */
  credential: string | null;
  errorMessage?: string;
  failure: unknown;
  host: SavedHost;
  hostIdentity: HostIdentity | null;
  live: LiveHost | null;
  /** Replaced or deselected connections a route still borrows. */
  retired: Set<LiveHost>;
  status: MultiHostWorkspaceHostStatus;
  transportKind: MultiHostWorkspaceTransportKind | null;
}

interface Waiter {
  hostId: string;
  reject(error: unknown): void;
  resolve(lease: MultiHostWorkspaceLease): void;
}

const EMPTY_SOCKETS: MultiHostWorkspaceSocketSummary = {
  muxHostCount: 0,
  muxSocketCount: 0,
  legacySocketCount: 0,
  slotLimit: MULTI_HOST_WORKSPACE_MUX_SLOT_LIMIT,
};

export const EMPTY_MULTI_HOST_WORKSPACE_SNAPSHOT: MultiHostWorkspaceSnapshot = {
  enabled: false,
  hosts: [],
  availableHosts: [],
  connectedCount: 0,
  offlineCount: 0,
  signInRequiredCount: 0,
  sockets: EMPTY_SOCKETS,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function classifyFailure(error: unknown): MultiHostWorkspaceHostStatus {
  if (isSavedHostSignInRequiredError(error)) return "sign-in-required";
  if (
    error instanceof RelayMuxCircuitOpenError &&
    error.reason !== "server_offline" &&
    error.reason !== "unknown_username"
  ) {
    return "error";
  }
  return "offline";
}

function sameRoute(left: SavedHost, right: SavedHost): boolean {
  return (
    left.relayUrl === right.relayUrl &&
    left.relayUsername === right.relayUsername &&
    left.srpUsername === right.srpUsername
  );
}

/**
 * The saved credential generation a connection resumes. A fresh sign-in or a
 * retired session changes it; a resume that refreshes the same session does
 * not.
 */
function credentialKey(host: SavedHost): string | null {
  const session = host.session;
  return session
    ? JSON.stringify([session.sessionId, session.sessionKey])
    : null;
}

function abortReason(signal: AbortSignal | undefined): unknown {
  return (
    signal?.reason ??
    new DOMException("Multi-host workspace wait was abandoned", "AbortError")
  );
}

function transportFailure(transport: SourceTransport): Error {
  if (transport instanceof SecureSourceTransport && transport.failure) {
    return transport.failure;
  }
  const lastError = transport.status
    .getSnapshot()
    .channels.find((channel) => channel.lastError)?.lastError;
  return new Error(lastError ?? "Connection disconnected");
}

function sameHostState(
  left: MultiHostWorkspaceHostState,
  right: MultiHostWorkspaceHostState,
): boolean {
  return (
    left.displayName === right.displayName &&
    left.relayUsername === right.relayUsername &&
    left.relayUrl === right.relayUrl &&
    left.sourceKey === right.sourceKey &&
    left.status === right.status &&
    left.errorMessage === right.errorMessage &&
    left.hostIdentity?.icon === right.hostIdentity?.icon &&
    left.runtime === right.runtime &&
    left.transportKind === right.transportKind &&
    left.borrowed === right.borrowed
  );
}

function sameAvailableHost(
  left: MultiHostWorkspaceAvailableHost,
  right: MultiHostWorkspaceAvailableHost,
): boolean {
  return (
    left.hostId === right.hostId &&
    left.displayName === right.displayName &&
    left.relayUsername === right.relayUsername &&
    left.hasSession === right.hasSession &&
    left.checked === right.checked
  );
}

function reuseList<T>(
  previous: readonly T[],
  next: T[],
  same: (left: T, right: T) => boolean,
): readonly T[] {
  if (previous.length !== next.length) return next;
  return next.every((item, index) => {
    const prior = previous[index];
    return prior !== undefined && (prior === item || same(prior, item));
  })
    ? previous
    : next;
}

function subscribeSavedHostRecords(listener: () => void): () => void {
  const unsubscribeWritten = onSavedHostsWritten(listener);
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SAVED_HOSTS_KEY) listener();
  };
  window.addEventListener("storage", handleStorage);
  return () => {
    unsubscribeWritten();
    window.removeEventListener("storage", handleStorage);
  };
}

export class MultiHostWorkspaceController {
  private readonly connector: MultiHostWorkspaceConnector;
  private readonly createSocketPool: () => MultiHostWorkspaceSocketPool;
  private readonly loadHosts: () => readonly SavedHost[];
  private readonly subscribeHosts: (listener: () => void) => () => void;
  private readonly readPreferences: () => MultiHostWorkspacePreferences;
  private readonly subscribeEnabled: (listener: () => void) => () => void;
  private readonly subscribeHostIds: (listener: () => void) => () => void;
  private readonly writeHostIds: (hostIds: readonly string[]) => void;
  private readonly retainInbox: (runtime: YaSourceRuntime) => () => void;
  private readonly reconnectOfflineAfterMs: number;
  private readonly listeners = new Set<Listener>();
  private readonly entries = new Map<string, HostEntry>();
  private readonly waiters = new Set<Waiter>();
  private candidates: readonly SavedHost[] = [];
  private checkedHosts: readonly SavedHost[] = [];
  private enabled = false;
  private pool: MultiHostWorkspaceSocketPool | null = null;
  private snapshot: MultiHostWorkspaceSnapshot =
    EMPTY_MULTI_HOST_WORKSPACE_SNAPSHOT;
  private unsubscribeEnabledChanges: (() => void) | null = null;
  private unsubscribeHostIdChanges: (() => void) | null = null;
  private unsubscribeHostChanges: (() => void) | null = null;
  private hostSyncQueued = false;
  private syncing = false;
  private syncAgain = false;
  private emitting = false;
  private emitAgain = false;

  constructor(options: MultiHostWorkspaceControllerOptions = {}) {
    this.connector = options.connector ?? createMultiHostWorkspaceConnector();
    this.createSocketPool =
      options.createSocketPool ?? (() => new RelayMuxSocketPool([]));
    this.loadHosts = options.loadHosts ?? (() => loadSavedHosts().hosts);
    this.subscribeHosts = options.subscribeHosts ?? subscribeSavedHostRecords;
    this.readPreferences =
      options.readPreferences ?? readMultiHostWorkspacePreferences;
    this.subscribeEnabled =
      options.subscribeEnabled ?? subscribeMultiHostWorkspaceEnabled;
    this.subscribeHostIds =
      options.subscribeHostIds ?? subscribeMultiHostWorkspaceHostIds;
    this.writeHostIds = options.writeHostIds ?? setMultiHostWorkspaceHostIds;
    this.retainInbox = options.retainInbox ?? retainBackgroundInbox;
    this.reconnectOfflineAfterMs =
      options.reconnectOfflineAfterMs ?? MULTI_HOST_RECONNECT_OFFLINE_AFTER_MS;
  }

  getSnapshot = (): MultiHostWorkspaceSnapshot => this.snapshot;

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /**
   * Bind to a provider lifetime. While the opt-in is off this holds only the
   * opt-in subscription. The returned cleanup releases everything.
   */
  mount(): () => void {
    this.unsubscribeEnabledChanges ??= this.subscribeEnabled(() => this.sync());
    this.sync();
    return () => this.shutdown();
  }

  /** Reconcile with the current preference and saved-host records. */
  sync(): void {
    if (this.syncing) {
      this.syncAgain = true;
      return;
    }
    this.syncing = true;
    try {
      do {
        this.syncAgain = false;
        this.reconcileWithPreferences();
      } while (this.syncAgain);
    } finally {
      this.syncing = false;
    }
    this.emit();
  }

  /** Whether a route for this saved host should borrow from the pool. */
  servesHost(hostId: string): boolean {
    const preferences = this.readPreferences();
    return (
      preferences.enabled &&
      selectMultiHostWorkspaceHosts(this.loadHosts(), preferences.hostIds).some(
        (host) => host.id === hostId,
      )
    );
  }

  setHostEnabled(hostId: string, enabled: boolean): void {
    const preferences = this.readPreferences();
    const current = (
      this.enabled
        ? this.checkedHosts
        : selectMultiHostWorkspaceHosts(this.loadHosts(), preferences.hostIds)
    ).map((host) => host.id);
    const next = enabled
      ? current.includes(hostId)
        ? current
        : [...current, hostId]
      : current.filter((id) => id !== hostId);
    this.writeHostIds(next);
    this.sync();
  }

  retryHost(hostId: string): void {
    const entry = this.entries.get(hostId);
    if (!entry?.checked || !this.canRetry(entry)) return;
    this.connectEntry(entry);
    this.emit();
  }

  retryAllOffline(): void {
    let retried = false;
    for (const entry of this.entries.values()) {
      if (
        !entry.checked ||
        (entry.status !== "offline" && entry.status !== "error") ||
        !this.canRetry(entry)
      ) {
        continue;
      }
      this.connectEntry(entry);
      retried = true;
    }
    if (retried) this.emit();
  }

  /**
   * Explicit logout: close the host's pooled connection, including one a
   * route still borrows, and leave it idle. Nothing redials it until a retry,
   * a route acquisition, a re-check or a new saved credential.
   */
  evictHost(hostId: string): void {
    const entry = this.entries.get(hostId);
    if (!entry) return;
    this.cancelAttempt(entry);
    const live = entry.live;
    entry.live = null;
    if (live) this.disposeLive(live);
    for (const retired of entry.retired) this.disposeLive(retired);
    entry.retired.clear();
    entry.status = "idle";
    entry.failure = new Error("Signed out of this host");
    entry.errorMessage = undefined;
    entry.hostIdentity = null;
    entry.transportKind = null;
    this.dropIfUnused(hostId, entry);
    this.maybeDisposePool();
    this.emit();
  }

  /** Peek at a warm connection without borrowing it. */
  getWarmConnection(hostId: string): MultiHostWorkspaceWarmConnection | null {
    const entry = this.entries.get(hostId);
    const live = entry?.live;
    if (
      !entry?.checked ||
      entry.status !== "connected" ||
      !live ||
      !this.holdsSavedCredential(entry, live)
    ) {
      return null;
    }
    return {
      hostId,
      sourceKey: live.connection.sourceKey,
      connection: live.connection.connection,
      runtime: live.connection.runtime,
    };
  }

  /** Borrow a warm connection now, or null when it is not connected. */
  borrowHostConnection(hostId: string): MultiHostWorkspaceLease | null {
    const lease = this.createLease(hostId);
    if (lease) this.emit();
    return lease;
  }

  /**
   * Borrow a host's connection, waiting for an in-flight connect or starting
   * one for an offline host. Rejects with the host's original failure, or
   * with the signal's reason once the caller abandons the wait.
   */
  acquireHostConnection(
    hostId: string,
    signal?: AbortSignal,
  ): Promise<MultiHostWorkspaceLease> {
    if (signal?.aborted) return Promise.reject(abortReason(signal));
    this.sync();
    const entry = this.entries.get(hostId);
    if (!entry?.checked) {
      return Promise.reject(
        new Error("Host is not active in the multi-host workspace"),
      );
    }
    const lease = this.borrowHostConnection(hostId);
    if (lease) return Promise.resolve(lease);
    if (!this.isHealthy(entry)) {
      if (!entry.host.session) {
        return Promise.reject(
          entry.failure ??
            new MultiHostSignInRequiredError("A saved session is required"),
        );
      }
      this.connectEntry(entry);
      this.emit();
    }
    return new Promise((resolve, reject) => {
      const handleAbort = () => {
        if (this.waiters.delete(waiter)) reject(abortReason(signal));
      };
      const waiter: Waiter = {
        hostId,
        resolve: (acquired) => {
          signal?.removeEventListener("abort", handleAbort);
          resolve(acquired);
        },
        reject: (error) => {
          signal?.removeEventListener("abort", handleAbort);
          reject(error);
        },
      };
      this.waiters.add(waiter);
      signal?.addEventListener("abort", handleAbort, { once: true });
    });
  }

  /** Tear down every connection and subscription; mount() may start again. */
  shutdown(): void {
    this.unsubscribeEnabledChanges?.();
    this.unsubscribeEnabledChanges = null;
    this.unsubscribeHostIdChanges?.();
    this.unsubscribeHostIdChanges = null;
    this.unsubscribeHostChanges?.();
    this.unsubscribeHostChanges = null;
    for (const entry of this.entries.values()) {
      this.cancelAttempt(entry);
      if (entry.live) this.disposeLive(entry.live);
      entry.live = null;
      for (const retired of entry.retired) this.disposeLive(retired);
      entry.retired.clear();
    }
    this.entries.clear();
    this.pool?.dispose();
    this.pool = null;
    this.enabled = false;
    this.candidates = [];
    this.checkedHosts = [];
    this.emit();
  }

  private reconcileWithPreferences(): void {
    const preferences = this.readPreferences();
    if (!preferences.enabled) {
      this.unsubscribeHostIdChanges?.();
      this.unsubscribeHostIdChanges = null;
      this.unsubscribeHostChanges?.();
      this.unsubscribeHostChanges = null;
      this.enabled = false;
      this.candidates = [];
      this.reconcile([]);
      return;
    }
    this.unsubscribeHostIdChanges ??= this.subscribeHostIds(() => this.sync());
    // Credential writers notify synchronously, sometimes from inside our own
    // connect; reconcile after the writer finishes.
    this.unsubscribeHostChanges ??= this.subscribeHosts(() => {
      if (this.hostSyncQueued) return;
      this.hostSyncQueued = true;
      queueMicrotask(() => {
        this.hostSyncQueued = false;
        if (this.unsubscribeHostChanges) this.sync();
      });
    });
    this.enabled = true;
    const hosts = this.loadHosts();
    this.candidates = selectMultiHostWorkspaceCandidates(hosts);
    this.reconcile(this.selectChecked(hosts, preferences.hostIds));
  }

  /**
   * The default selection follows stored sessions, but a checked host whose
   * session was just retired stays checked as sign-in-required rather than
   * vanishing before its rejection reaches a waiting route.
   */
  private selectChecked(
    hosts: readonly SavedHost[],
    hostIds: readonly string[] | null,
  ): readonly SavedHost[] {
    const selected = selectMultiHostWorkspaceHosts(hosts, hostIds);
    if (hostIds !== null) return selected;
    const selectedIds = new Set(selected.map((host) => host.id));
    return this.candidates.filter(
      (host) =>
        selectedIds.has(host.id) ||
        (!host.session && this.entries.get(host.id)?.checked === true),
    );
  }

  private reconcile(checkedHosts: readonly SavedHost[]): void {
    this.checkedHosts = checkedHosts;
    const checkedIds = new Set(checkedHosts.map((host) => host.id));
    for (const [hostId, entry] of this.entries) {
      if (checkedIds.has(hostId)) continue;
      if (entry.checked) {
        // A route still borrowing it keeps the connection, but the workspace
        // drops its own activity, Inbox and identity subscriptions now.
        entry.checked = false;
        this.cancelAttempt(entry);
        this.detachLive(entry);
      }
      this.dropIfUnused(hostId, entry);
    }
    this.pool?.setHosts(this.poolHosts());

    for (const host of checkedHosts) {
      const entry = this.entries.get(host.id);
      if (!entry) {
        const created: HostEntry = {
          attempt: null,
          checked: true,
          credential: null,
          failure: undefined,
          host,
          hostIdentity: null,
          live: null,
          retired: new Set(),
          status: "idle",
          transportKind: null,
        };
        this.entries.set(host.id, created);
        this.connectOrRequireSignIn(created);
        continue;
      }
      const previous = entry.host;
      const wasChecked = entry.checked;
      entry.host = host;
      entry.checked = true;
      if (
        !sameRoute(previous, host) ||
        credentialKey(host) !== entry.credential
      ) {
        // A new route or saved credential replaces the pooled connection; a
        // route borrowing the old one keeps it until it releases.
        this.connectOrRequireSignIn(entry);
      } else if (!wasChecked && !this.isHealthy(entry)) {
        // Re-checked hosts reconnect; an unchanged offline or signed-out host
        // waits for an explicit retry.
        this.connectOrRequireSignIn(entry);
      }
    }
    this.maybeDisposePool();
  }

  private isHealthy(entry: HostEntry): boolean {
    return (
      !!entry.attempt ||
      (!!entry.live &&
        (entry.status === "connected" || entry.status === "connecting"))
    );
  }

  private canRetry(entry: HostEntry): boolean {
    return !!entry.host.session && !this.isHealthy(entry);
  }

  /** Whether this connection still uses the host's saved credential. */
  private holdsSavedCredential(entry: HostEntry, live: LiveHost): boolean {
    if (live.credential !== entry.credential) return false;
    const saved = this.loadHosts().find((host) => host.id === entry.host.id);
    return !!saved && credentialKey(saved) === live.credential;
  }

  private poolHosts(): SavedHost[] {
    return this.checkedHosts.filter((host) => !!host.session);
  }

  private ensurePool(): MultiHostWorkspaceSocketPool {
    if (!this.pool) {
      this.pool = this.createSocketPool();
      this.pool.setHosts(this.poolHosts());
    }
    return this.pool;
  }

  private maybeDisposePool(): void {
    if (!this.pool) return;
    for (const entry of this.entries.values()) {
      if (entry.live || entry.attempt || entry.retired.size > 0) return;
    }
    this.pool.dispose();
    this.pool = null;
  }

  private connectOrRequireSignIn(entry: HostEntry): void {
    if (entry.host.session) this.connectEntry(entry);
    else this.requireSignIn(entry);
  }

  private requireSignIn(entry: HostEntry): void {
    entry.credential = null;
    // A rejected resume retires its session before the typed rejection
    // reaches us; that rejection, not this notification, settles the host.
    if (entry.attempt) return;
    this.detachLive(entry);
    if (entry.status === "sign-in-required" && entry.failure) return;
    const failure = new MultiHostSignInRequiredError(
      "A saved session is required",
    );
    entry.status = "sign-in-required";
    entry.failure = failure;
    entry.errorMessage = failure.message;
    entry.hostIdentity = null;
  }

  private connectEntry(entry: HostEntry): void {
    this.cancelAttempt(entry);
    this.detachLive(entry);
    // The attempt also bounds the connection's lifetime: reconnects reuse
    // this socket factory, and disposal aborts it.
    const attempt = new AbortController();
    const host = entry.host;
    const credential = credentialKey(host);
    entry.attempt = attempt;
    entry.credential = credential;
    entry.status = "connecting";
    entry.failure = undefined;
    entry.errorMessage = undefined;
    entry.hostIdentity = null;
    entry.transportKind = null;

    const openPooledSocket = this.ensurePool().createSocketFactory(host);
    const openRelaySocket: RelaySocketFactory = async (options) => {
      attempt.signal.throwIfAborted();
      const opening = new AbortController();
      const abortOpening = () => opening.abort();
      attempt.signal.addEventListener("abort", abortOpening, { once: true });
      options.signal?.addEventListener("abort", abortOpening, { once: true });
      if (options.signal?.aborted) opening.abort();
      let socket: Awaited<ReturnType<RelaySocketFactory>>;
      try {
        socket = await openPooledSocket({ ...options, signal: opening.signal });
      } finally {
        attempt.signal.removeEventListener("abort", abortOpening);
        options.signal?.removeEventListener("abort", abortOpening);
      }
      if (attempt.signal.aborted) {
        // Disposed while the socket or circuit was opening: never adopt it.
        socket.close();
        throw new DOMException(
          "Multi-host workspace connection was disposed",
          "AbortError",
        );
      }
      const current =
        entry.attempt === attempt || entry.live?.attempt === attempt;
      const kind = isRelayMuxCircuitSocket(socket) ? "mux" : "ws";
      for (const live of [entry.live, ...entry.retired]) {
        if (live?.attempt === attempt) live.transportKind = kind;
      }
      if (current && entry.transportKind !== kind) {
        entry.transportKind = kind;
        this.emit();
      }
      return socket;
    };

    void this.connector(host, { signal: attempt.signal, openRelaySocket })
      .then(
        (connection) => {
          if (entry.attempt !== attempt) {
            connection.dispose();
            return;
          }
          entry.attempt = null;
          if (credentialKey(entry.host) !== credential) {
            // The saved credential changed or was retired meanwhile.
            attempt.abort();
            connection.dispose();
            this.connectOrRequireSignIn(entry);
            this.maybeDisposePool();
            this.emit();
            return;
          }
          this.installLive(entry, connection, attempt, credential);
        },
        (error: unknown) => {
          if (entry.attempt !== attempt) return;
          entry.attempt = null;
          this.applyFailure(entry, error);
          if (!entry.host.session) this.requireSignIn(entry);
          else if (entry.status !== "sign-in-required") {
            this.readoptRetired(entry);
          }
          this.maybeDisposePool();
          this.emit();
        },
      )
      .catch((error: unknown) => {
        // A failing dispose or subscriber must not become an unhandled
        // rejection that hides the host's real state.
        console.warn("[MultiHostWorkspace] Host install failed:", error);
      });
  }

  private installLive(
    entry: HostEntry,
    connection: MultiHostWorkspaceConnection,
    attempt: AbortController,
    credential: string | null,
  ): void {
    const live: LiveHost = {
      attempt,
      borrowers: 0,
      connection,
      credential,
      disposed: false,
      host: entry.host,
      identityLoaded: false,
      offlineTimer: null,
      reconnectExpired: false,
      releases: [],
      transportKind: entry.transportKind,
    };
    this.adoptLive(entry, live);
  }

  /** Make this the host's connection and start the workspace's use of it. */
  private adoptLive(entry: HostEntry, live: LiveHost): void {
    entry.live = live;
    entry.transportKind = live.transportKind;
    const { runtime } = live.connection;
    live.releases.push(
      () => this.clearOfflineTimer(live),
      runtime.transport.status.subscribe(() =>
        this.syncLiveStatus(entry, live),
      ),
      runtime.summary.retainActivitySubscription(),
      this.retainInbox(runtime),
      subscribeServerSettingsSnapshots(() => this.syncIdentity(entry, live)),
    );
    this.syncLiveStatus(entry, live);
  }

  /**
   * A route can still borrow the connection a failed redial was to replace,
   * and that connection keeps reconnecting. Follow it again, so the host does
   * not read Offline after the route's own connection has recovered.
   */
  private readoptRetired(entry: HostEntry): void {
    for (const live of [...entry.retired].reverse()) {
      const { state } = live.connection.runtime.transport.status.getSnapshot();
      if (
        (state !== "reconnecting" && state !== "ready") ||
        live.credential !== entry.credential ||
        !sameRoute(live.host, entry.host)
      ) {
        continue;
      }
      entry.retired.delete(live);
      // The failed redial's status stands until the reconnect succeeds.
      live.reconnectExpired = state === "reconnecting";
      live.identityLoaded = false;
      this.adoptLive(entry, live);
      return;
    }
  }

  private syncLiveStatus(entry: HostEntry, live: LiveHost): void {
    if (entry.live !== live) return;
    const transport = live.connection.runtime.transport;
    const state = transport.status.getSnapshot().state;
    if (state !== "reconnecting") {
      this.clearOfflineTimer(live);
      live.reconnectExpired = false;
    }
    if (state === "ready") {
      if (entry.status !== "connected") {
        entry.status = "connected";
        entry.failure = undefined;
        entry.errorMessage = undefined;
        void this.loadIdentity(entry, live);
      }
    } else if (state === "disconnected") {
      // The manager reports the exhausted cause just after the state change.
      queueMicrotask(() => this.handleDisconnected(entry, live));
      return;
    } else if (state === "reconnecting" && live.reconnectExpired) {
      // Already Offline; the transport still retries underneath.
      return;
    } else {
      entry.status = "connecting";
      entry.hostIdentity = null;
      live.identityLoaded = false;
      if (state === "reconnecting") this.armOfflineTimer(entry, live);
    }
    this.emit();
  }

  private armOfflineTimer(entry: HostEntry, live: LiveHost): void {
    if (live.offlineTimer !== null) return;
    live.offlineTimer = setTimeout(() => {
      live.offlineTimer = null;
      const transport = live.connection.runtime.transport;
      if (
        entry.live !== live ||
        transport.status.getSnapshot().state !== "reconnecting"
      ) {
        return;
      }
      live.reconnectExpired = true;
      this.applyFailure(entry, transportFailure(transport));
      this.emit();
    }, this.reconnectOfflineAfterMs);
  }

  private clearOfflineTimer(live: LiveHost): void {
    if (live.offlineTimer === null) return;
    clearTimeout(live.offlineTimer);
    live.offlineTimer = null;
  }

  private handleDisconnected(entry: HostEntry, live: LiveHost): void {
    const transport = live.connection.runtime.transport;
    if (
      entry.live !== live ||
      transport.status.getSnapshot().state !== "disconnected"
    ) {
      return;
    }
    live.identityLoaded = false;
    this.applyFailure(entry, transportFailure(transport));
    // A borrowing route still references this connection; it is torn down
    // when the last borrower releases it.
    if (live.borrowers === 0) {
      this.detachLive(entry);
      this.maybeDisposePool();
    }
    this.emit();
  }

  /** Host identity loads on its own, so a slow `/inbox` never delays it. */
  private async loadIdentity(entry: HostEntry, live: LiveHost): Promise<void> {
    const { runtime, sourceKey } = live.connection;
    const requestStartedAt = Date.now();
    let response: ServerSettingsResponse | undefined;
    try {
      response =
        await runtime.transport.fetch<ServerSettingsResponse>("/settings");
    } catch {
      return;
    }
    if (entry.live !== live || entry.status !== "connected") return;
    const settings = response?.settings;
    if (!settings || typeof settings !== "object") return;
    live.identityLoaded = true;
    acceptServerSettingsSnapshot(sourceKey, settings, requestStartedAt);
    this.syncIdentity(entry, live);
  }

  /** Follows identity edits made while connected; offline clears it. */
  private syncIdentity(entry: HostEntry, live: LiveHost): void {
    if (
      entry.live !== live ||
      !live.identityLoaded ||
      entry.status !== "connected"
    ) {
      return;
    }
    const icon =
      getServerSettingsSnapshot(live.connection.sourceKey).settings
        ?.hostIdentity?.icon ?? null;
    if ((entry.hostIdentity?.icon ?? null) === icon) return;
    entry.hostIdentity = icon ? { icon } : null;
    this.emit();
  }

  private applyFailure(entry: HostEntry, error: unknown): void {
    entry.status = classifyFailure(error);
    entry.failure = error;
    entry.errorMessage = errorMessage(error);
    entry.hostIdentity = null;
  }

  private cancelAttempt(entry: HostEntry): void {
    const attempt = entry.attempt;
    entry.attempt = null;
    attempt?.abort();
  }

  /**
   * Stop the workspace's own use of the current connection. One a route
   * still borrows is retired and closes on its last release.
   */
  private detachLive(entry: HostEntry): void {
    const live = entry.live;
    if (!live) return;
    entry.live = null;
    entry.hostIdentity = null;
    entry.transportKind = null;
    for (const release of live.releases.splice(0)) release();
    if (live.borrowers > 0) entry.retired.add(live);
    else this.disposeLive(live);
  }

  private disposeLive(live: LiveHost): void {
    if (live.disposed) return;
    live.disposed = true;
    for (const release of live.releases.splice(0)) release();
    live.attempt.abort();
    live.connection.dispose();
  }

  private dropIfUnused(hostId: string, entry: HostEntry): void {
    if (
      entry.checked ||
      entry.attempt ||
      entry.live ||
      entry.retired.size > 0 ||
      this.entries.get(hostId) !== entry
    ) {
      return;
    }
    this.entries.delete(hostId);
  }

  private createLease(hostId: string): MultiHostWorkspaceLease | null {
    const warm = this.getWarmConnection(hostId);
    const entry = this.entries.get(hostId);
    const live = entry?.live;
    if (!warm || !entry || !live) return null;
    live.borrowers += 1;
    let released = false;
    return {
      ...warm,
      release: () => {
        if (released) return;
        released = true;
        live.borrowers = Math.max(0, live.borrowers - 1);
        if (live.borrowers === 0 && !live.disposed) {
          if (entry.retired.delete(live)) {
            this.disposeLive(live);
          } else if (
            entry.live === live &&
            !this.isHealthy(entry) &&
            // Offline only by the reconnect grace: the transport is still
            // retrying, so it stays pooled and may recover on its own.
            !live.reconnectExpired
          ) {
            this.detachLive(entry);
          }
          this.dropIfUnused(hostId, entry);
          this.maybeDisposePool();
        }
        this.emit();
      },
    };
  }

  private settleWaiters(): void {
    for (const waiter of [...this.waiters]) {
      const entry = this.entries.get(waiter.hostId);
      if (!entry?.checked) {
        this.waiters.delete(waiter);
        waiter.reject(
          new Error("Host is no longer active in the multi-host workspace"),
        );
        continue;
      }
      if (entry.status === "connected") {
        const lease = this.createLease(waiter.hostId);
        if (!lease) continue;
        this.waiters.delete(waiter);
        this.emitAgain = true;
        waiter.resolve(lease);
        continue;
      }
      if (
        !entry.attempt &&
        (entry.status === "idle" ||
          entry.status === "offline" ||
          entry.status === "sign-in-required" ||
          entry.status === "error")
      ) {
        this.waiters.delete(waiter);
        waiter.reject(
          entry.failure ?? new Error(entry.errorMessage ?? entry.status),
        );
      }
    }
  }

  private emit(): void {
    if (this.emitting) {
      this.emitAgain = true;
      return;
    }
    this.emitting = true;
    try {
      do {
        this.emitAgain = false;
        this.settleWaiters();
        const next = this.createSnapshot();
        if (next === this.snapshot) continue;
        this.snapshot = next;
        for (const listener of [...this.listeners]) {
          listener();
        }
      } while (this.emitAgain);
    } finally {
      this.emitting = false;
    }
  }

  private createSnapshot(): MultiHostWorkspaceSnapshot {
    const previous = this.snapshot;
    const previousHosts = new Map(
      previous.hosts.map((host) => [host.hostId, host]),
    );
    const hosts: MultiHostWorkspaceHostState[] = [];
    for (const host of this.checkedHosts) {
      const entry = this.entries.get(host.id);
      if (!entry?.checked) continue;
      const next: MultiHostWorkspaceHostState = {
        hostId: host.id,
        displayName: entry.host.displayName,
        relayUsername: entry.host.relayUsername ?? "",
        relayUrl: entry.host.relayUrl ?? "",
        sourceKey: resolveSourceKeyForSavedHost(entry.host),
        status: entry.status,
        ...(entry.errorMessage ? { errorMessage: entry.errorMessage } : {}),
        hostIdentity: entry.hostIdentity,
        runtime: entry.live?.connection.runtime ?? null,
        transportKind: entry.transportKind,
        borrowed: (entry.live?.borrowers ?? 0) > 0 || entry.retired.size > 0,
      };
      const prior = previousHosts.get(host.id);
      hosts.push(prior && sameHostState(prior, next) ? prior : next);
    }
    const checkedIds = new Set(hosts.map((host) => host.hostId));
    const availableHosts = this.candidates.map((host) => ({
      hostId: host.id,
      displayName: host.displayName,
      relayUsername: host.relayUsername ?? "",
      hasSession: !!host.session,
      checked: checkedIds.has(host.id),
    }));

    let muxHostCount = 0;
    let legacySocketCount = 0;
    const muxGroups = new Set<string>();
    for (const entry of this.entries.values()) {
      if (!entry.live && !entry.attempt) continue;
      if (entry.transportKind === "mux") {
        muxHostCount += 1;
        const group = entry.host.relayUrl
          ? relayEndpoints(entry.host.relayUrl)?.key
          : undefined;
        muxGroups.add(group ?? entry.host.relayUrl ?? "");
      } else if (entry.transportKind === "ws") {
        legacySocketCount += 1;
      }
    }
    const sockets: MultiHostWorkspaceSocketSummary =
      previous.sockets.muxHostCount === muxHostCount &&
      previous.sockets.muxSocketCount === muxGroups.size &&
      previous.sockets.legacySocketCount === legacySocketCount
        ? previous.sockets
        : {
            muxHostCount,
            muxSocketCount: muxGroups.size,
            legacySocketCount,
            slotLimit: MULTI_HOST_WORKSPACE_MUX_SLOT_LIMIT,
          };

    const next: MultiHostWorkspaceSnapshot = {
      enabled: this.enabled,
      hosts: reuseList(previous.hosts, hosts, sameHostState),
      availableHosts: reuseList(
        previous.availableHosts,
        availableHosts,
        sameAvailableHost,
      ),
      connectedCount: hosts.filter((host) => host.status === "connected")
        .length,
      offlineCount: hosts.filter(
        (host) => host.status === "offline" || host.status === "error",
      ).length,
      signInRequiredCount: hosts.filter(
        (host) => host.status === "sign-in-required",
      ).length,
      sockets,
    };
    return next.enabled === previous.enabled &&
      next.hosts === previous.hosts &&
      next.availableHosts === previous.availableHosts &&
      next.sockets === previous.sockets
      ? previous
      : next;
  }
}

/**
 * Production connector: resumes the saved session over the pooled relay
 * socket and attaches it to the host's shared source runtime. Disposal
 * detaches only this connection, and keeps the runtime registered while it is
 * the route's current source.
 */
function createMultiHostWorkspaceConnector(
  registry: SourceRuntimeRegistry = getSourceRuntimeRegistry(),
  getCurrentSourceKey: () => ClientSummarySourceKey = getCurrentClientSummarySourceKey,
): MultiHostWorkspaceConnector {
  return async (host, { signal, openRelaySocket }) => {
    const connection = await connectSavedHost(host, signal, openRelaySocket);
    try {
      signal.throwIfAborted();
      const sourceKey = resolveSourceKeyForSavedHost(host);
      const transport = registry.registerSourceTransport(sourceKey, {
        kind: "secure",
      });
      if (!(transport instanceof SecureSourceTransport)) {
        throw new Error("Saved host did not create a secure source transport");
      }
      transport.attach(connection);
      const runtime = registry.getOrCreateSourceRuntime(sourceKey);
      return {
        connection,
        runtime,
        sourceKey,
        dispose: () => {
          if (!transport.isAttached(connection)) {
            connection.close();
          } else if (getCurrentSourceKey() === sourceKey) {
            transport.detach();
            connection.close();
          } else {
            registry.disposeSource(sourceKey);
          }
        },
      };
    } catch (error) {
      connection.close();
      throw error;
    }
  };
}
