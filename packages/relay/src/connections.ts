import {
  DEFAULT_RELAY_CHANNEL,
  DEFAULT_RELAY_WAITING_POOL_SIZE,
  RELAY_WAITING_POOL_CAPABILITY,
  type RelayChannel,
  type RelayServerCompatibilityMetadata,
  isValidRelayUsername,
} from "@yep-anywhere/shared";
import type { Logger } from "pino";
import type { WebSocket } from "ws";
import {
  DEFAULT_PENDING_CLIENT_MAX_PER_KEY,
  DEFAULT_PENDING_CLIENT_TIMEOUT_MS,
  DEFAULT_RECENT_CLAIM_WINDOW_MS,
} from "./config.js";
import type { UsernameRegistry } from "./registry.js";
import type { RelayTelemetryRecorder } from "./telemetry.js";

export type RegistrationResult =
  | "registered"
  | "username_taken"
  | "invalid_username";

export interface ConnectedConnectionResult {
  status: "connected";
  serverWs: WebSocket;
  server: ActiveRelayServer | null;
}

export type ConnectionResult =
  | ConnectedConnectionResult
  | { status: "server_offline" }
  | { status: "unknown_username" };

export interface PendingClientCallbacks {
  onConnected(result: ConnectedConnectionResult): void;
  onError(reason: "server_offline"): void;
}

interface PendingClientWaiter {
  client: RelayClientEndpoint;
  username: string;
  channel: RelayChannel;
  onConnected: PendingClientCallbacks["onConnected"];
  onError: PendingClientCallbacks["onError"];
  timer: ReturnType<typeof setTimeout>;
}

export type CloseResult =
  | { kind: "waiting_server_closed"; server: ActiveRelayServer | null }
  | {
      kind: "pair_disconnected";
      initiator: "server" | "client";
      server: ActiveRelayServer | null;
    }
  | { kind: "none" };

export interface RelayClientEndpoint {
  /** Stable object identity used to route and close this logical client. */
  key: object;
  close(code: number, reason: string): void;
  send(data: Buffer, isBinary: boolean): void;
}

interface Pair {
  server: WebSocket;
  client: RelayClientEndpoint;
  /** Armed until the client forwards its first frame. */
  firstMessageTimer?: ReturnType<typeof setTimeout>;
}

export interface ConnectionManagerOptions {
  /**
   * Close a pair whose client sends nothing within this window (0 disables).
   * The server learns of a claim only from the client's first frame, so a
   * silent client would otherwise leave the server unreachable.
   */
  pairFirstMessageTimeoutMs?: number;
  /** Called after a silent pair is closed. */
  onSilentPairClosed?: (username: string) => void;
  /** Number of standby waiting sockets accepted per pool-capable server/channel. */
  waitingPoolSize?: number;
  /** How long to hold a colliding client while a recently-claimed server refills (0 disables). */
  pendingClientTimeoutMs?: number;
  /** Maximum queued colliding clients per (username, channel). */
  pendingClientMaxPerKey?: number;
  /** Window after a claim during which a server is treated as actively refilling. */
  recentClaimWindowMs?: number;
}

export const SILENT_PAIR_CLOSE_REASON = "No data after pairing";

/** Production wiring: time out silent pairs and record each one. */
export function silentPairOptions(
  config: {
    pairFirstMessageTimeoutMs: number;
    waitingPoolSize?: number;
    pendingClientTimeoutMs?: number;
    pendingClientMaxPerKey?: number;
    recentClaimWindowMs?: number;
  },
  logger: Logger,
  telemetry: RelayTelemetryRecorder,
): ConnectionManagerOptions {
  return {
    pairFirstMessageTimeoutMs: config.pairFirstMessageTimeoutMs,
    waitingPoolSize: config.waitingPoolSize,
    pendingClientTimeoutMs: config.pendingClientTimeoutMs,
    pendingClientMaxPerKey: config.pendingClientMaxPerKey,
    recentClaimWindowMs: config.recentClaimWindowMs,
    onSilentPairClosed: (username) => {
      telemetry.record({
        event: "pair_disconnected",
        username,
        initiator: "client",
        closeCode: 1000,
        closeReason: SILENT_PAIR_CLOSE_REASON,
      });
      logger.info({ username }, "Closed pair whose client sent nothing");
    },
  };
}

export interface ActiveRelayServer extends RelayServerCompatibilityMetadata {
  username: string;
  channel: RelayChannel;
  installId: string;
  connectedAt: string;
  state: "waiting" | "paired";
}

interface SummaryBucket<T> {
  value: T | null;
  count: number;
}

export interface ActiveRelayServerSummary {
  appVersions: SummaryBucket<string>[];
  resumeProtocolVersions: SummaryBucket<number>[];
  renderProtocolVersions: SummaryBucket<number>[];
  remoteCompatibilityLevels: SummaryBucket<number>[];
  capabilities: Array<{ capability: string; count: number }>;
}

/**
 * Manages WebSocket connections for the relay.
 *
 * Responsibilities:
 * - Track waiting server connections (one per username)
 * - Match clients to waiting servers
 * - Forward messages between paired connections
 * - Clean up on disconnect
 */
export class ConnectionManager {
  /** Waiting server connections by username/channel (FIFO standby pool). */
  private waiting = new Map<string, WebSocket[]>();
  /** Clients briefly queued while a recently-claimed server refills. */
  private pendingClients = new Map<string, PendingClientWaiter[]>();
  /** Lookup from logical client key to its queued waiter entry. */
  private pendingClientLookup = new Map<
    object,
    { waitingKey: string; waiter: PendingClientWaiter }
  >();
  /** Timestamp of the most recent claim per username/channel. */
  private recentClaims = new Map<string, number>();
  /** Active server/client pairs */
  private pairs = new Set<Pair>();
  /** Lookup from server WebSocket or logical client identity to its pair. */
  private pairLookup = new Map<object, Pair>();
  /** Active server connections keyed by the server WebSocket. */
  private activeServers = new Map<WebSocket, ActiveRelayServer>();
  /** Registry for username validation */
  private registry: UsernameRegistry;
  private readonly options: ConnectionManagerOptions;
  private readonly waitingPoolSize: number;
  private readonly pendingClientTimeoutMs: number;
  private readonly pendingClientMaxPerKey: number;
  private readonly recentClaimWindowMs: number;

  constructor(
    registry: UsernameRegistry,
    options: ConnectionManagerOptions = {},
  ) {
    this.registry = registry;
    this.options = options;
    this.waitingPoolSize = clampWaitingPoolSize(options.waitingPoolSize);
    this.pendingClientTimeoutMs = Math.max(
      0,
      options.pendingClientTimeoutMs ?? DEFAULT_PENDING_CLIENT_TIMEOUT_MS,
    );
    this.pendingClientMaxPerKey = Math.max(
      1,
      options.pendingClientMaxPerKey ?? DEFAULT_PENDING_CLIENT_MAX_PER_KEY,
    );
    this.recentClaimWindowMs = Math.max(
      0,
      options.recentClaimWindowMs ?? DEFAULT_RECENT_CLAIM_WINDOW_MS,
    );
  }

  getWaitingPoolSize(): number {
    return this.waitingPoolSize;
  }

  /**
   * Register a server's waiting connection.
   *
   * @param ws - The WebSocket connection
   * @param username - Username to register
   * @param installId - Installation ID for ownership verification
   * @returns Registration result
   */
  registerServer(
    ws: WebSocket,
    username: string,
    installId: string,
    metadata: RelayServerCompatibilityMetadata = {},
    channel: RelayChannel = DEFAULT_RELAY_CHANNEL,
  ): RegistrationResult {
    // Validate username format
    if (!isValidRelayUsername(username)) {
      return "invalid_username";
    }

    // Check registry (persistent ownership)
    if (!this.registry.canRegister(username, installId)) {
      return "username_taken";
    }

    // Register in persistent storage
    if (!this.registry.register(username, installId)) {
      return "username_taken";
    }

    const waitingKey = relayWaitKey(username, channel);
    const supportsWaitingPool =
      metadata.capabilities?.includes(RELAY_WAITING_POOL_CAPABILITY) === true;
    const poolLimit = supportsWaitingPool ? this.waitingPoolSize : 1;
    const queue = this.waiting.get(waitingKey) ?? [];

    if (!supportsWaitingPool) {
      // Legacy server without waiting_pool capability: replace any existing waiting socket.
      for (const existingWaiting of queue.splice(0)) {
        this.activeServers.delete(existingWaiting);
        try {
          existingWaiting.close(1000, "Replaced by new connection");
        } catch {
          // Ignore close errors
        }
      }
    } else {
      // Pool-capable server: keep up to poolLimit standby sockets, evicting oldest on overflow.
      while (queue.length >= poolLimit) {
        const evicted = queue.shift();
        if (!evicted) break;
        this.activeServers.delete(evicted);
        try {
          evicted.close(1000, "Replaced by new connection");
        } catch {
          // Ignore close errors
        }
      }
    }

    // Store as waiting connection
    queue.push(ws);
    this.waiting.set(waitingKey, queue);
    this.activeServers.set(ws, {
      username,
      channel,
      installId,
      connectedAt: new Date().toISOString(),
      state: "waiting",
      appVersion: metadata.appVersion,
      resumeProtocolVersion: metadata.resumeProtocolVersion,
      renderProtocolVersion: metadata.renderProtocolVersion,
      remoteCompatibilityLevel: metadata.remoteCompatibilityLevel,
      capabilities: metadata.capabilities
        ? [...metadata.capabilities]
        : undefined,
    });

    return "registered";
  }

  /**
   * Connect a client to a waiting server.
   *
   * @param ws - The client WebSocket connection
   * @param username - Username to connect to
   * @returns Connection result with server WebSocket on success
   */
  connectClient(ws: WebSocket, username: string): ConnectionResult {
    return this.connectClientChannel(ws, username, DEFAULT_RELAY_CHANNEL);
  }

  connectClientChannel(
    ws: WebSocket,
    username: string,
    channel: RelayChannel = DEFAULT_RELAY_CHANNEL,
  ): ConnectionResult {
    return this.connectClientEndpoint(
      {
        key: ws,
        close: (code, reason) => ws.close(code, reason),
        send: (data, isBinary) => ws.send(data, { binary: isBinary }),
      },
      username,
      channel,
    );
  }

  connectClientEndpoint(
    client: RelayClientEndpoint,
    username: string,
    channel: RelayChannel = DEFAULT_RELAY_CHANNEL,
  ): ConnectionResult {
    // Check if username is registered at all
    if (!this.registry.isRegistered(username)) {
      return { status: "unknown_username" };
    }

    // Check if server is currently online (has a waiting connection)
    const waitingKey = relayWaitKey(username, channel);
    const serverWs = this.popWaitingSocket(waitingKey);
    if (!serverWs) {
      return { status: "server_offline" };
    }

    return this.pairWithServer(serverWs, client, username, waitingKey);
  }

  /**
   * Hold a client briefly in a FIFO rendezvous queue when the server has no
   * waiting socket right now but was recently claimed or has an active pair.
   * Returns false if the server appears genuinely offline or the queue is full.
   */
  enqueuePendingClient(
    client: RelayClientEndpoint,
    username: string,
    channel: RelayChannel,
    callbacks: PendingClientCallbacks,
  ): boolean {
    if (this.pendingClientTimeoutMs <= 0) return false;
    if (!this.registry.isRegistered(username)) return false;

    const waitingKey = relayWaitKey(username, channel);
    if (!this.isRecentlyActiveForRefill(username, channel, waitingKey)) {
      return false;
    }
    const queue = this.pendingClients.get(waitingKey) ?? [];
    if (queue.length >= this.pendingClientMaxPerKey) {
      return false;
    }

    const waiter: PendingClientWaiter = {
      client,
      username,
      channel,
      onConnected: callbacks.onConnected,
      onError: callbacks.onError,
      timer: setTimeout(() => {
        if (!this.removePendingClient(client.key)) return;
        callbacks.onError("server_offline");
      }, this.pendingClientTimeoutMs),
    };
    waiter.timer.unref?.();

    queue.push(waiter);
    this.pendingClients.set(waitingKey, queue);
    this.pendingClientLookup.set(client.key, { waitingKey, waiter });
    return true;
  }

  /**
   * Cancel a previously queued client (e.g. if it disconnected before pairing).
   */
  cancelPendingClient(clientKey: object): boolean {
    return this.removePendingClient(clientKey);
  }

  /**
   * Pair any queued pending clients with newly registered waiting sockets.
   * Call after sending `server_registered` so the server observes registration
   * before any forwarded client frame.
   */
  drainPendingClients(
    username: string,
    channel: RelayChannel = DEFAULT_RELAY_CHANNEL,
  ): number {
    const waitingKey = relayWaitKey(username, channel);
    let pairedCount = 0;

    for (;;) {
      const pendingQueue = this.pendingClients.get(waitingKey);
      if (!pendingQueue || pendingQueue.length === 0) break;
      const serverWs = this.popWaitingSocket(waitingKey);
      if (!serverWs) break;

      const waiter = pendingQueue.shift()!;
      if (pendingQueue.length === 0) {
        this.pendingClients.delete(waitingKey);
      }
      clearTimeout(waiter.timer);
      this.pendingClientLookup.delete(waiter.client.key);

      const result = this.pairWithServer(
        serverWs,
        waiter.client,
        waiter.username,
        waitingKey,
      );
      waiter.onConnected(result);
      pairedCount += 1;
    }

    return pairedCount;
  }

  getPendingClientCount(): number {
    return this.pendingClientLookup.size;
  }

  private popWaitingSocket(waitingKey: string): WebSocket | null {
    const queue = this.waiting.get(waitingKey);
    if (!queue || queue.length === 0) return null;
    const serverWs = queue.shift() ?? null;
    if (queue.length === 0) {
      this.waiting.delete(waitingKey);
    }
    return serverWs;
  }

  private isRecentlyActiveForRefill(
    username: string,
    channel: RelayChannel,
    waitingKey: string,
  ): boolean {
    const lastClaimAt = this.recentClaims.get(waitingKey);
    if (
      lastClaimAt !== undefined &&
      Date.now() - lastClaimAt <= this.recentClaimWindowMs
    ) {
      return true;
    }
    for (const server of this.activeServers.values()) {
      if (
        server.username === username &&
        server.channel === channel &&
        server.state === "paired"
      ) {
        return true;
      }
    }
    return false;
  }

  private removePendingClient(clientKey: object): boolean {
    const entry = this.pendingClientLookup.get(clientKey);
    if (!entry) return false;
    this.pendingClientLookup.delete(clientKey);
    clearTimeout(entry.waiter.timer);
    const queue = this.pendingClients.get(entry.waitingKey);
    if (queue) {
      const idx = queue.indexOf(entry.waiter);
      if (idx !== -1) queue.splice(idx, 1);
      if (queue.length === 0) {
        this.pendingClients.delete(entry.waitingKey);
      }
    }
    return true;
  }

  private pairWithServer(
    serverWs: WebSocket,
    client: RelayClientEndpoint,
    username: string,
    waitingKey: string,
  ): ConnectedConnectionResult {
    const serverInfo = this.activeServers.get(serverWs);
    if (serverInfo) {
      serverInfo.state = "paired";
    }
    this.recentClaims.set(waitingKey, Date.now());

    // Create pair
    const pair: Pair = { server: serverWs, client };
    this.pairs.add(pair);
    this.pairLookup.set(serverWs, pair);
    this.pairLookup.set(client.key, pair);
    const timeoutMs = this.options.pairFirstMessageTimeoutMs ?? 0;
    if (timeoutMs > 0) {
      pair.firstMessageTimer = setTimeout(
        () => this.closeSilentPair(pair, username),
        timeoutMs,
      );
      pair.firstMessageTimer.unref?.();
    }

    // Update last seen for the username
    this.registry.updateLastSeen(username);

    return { status: "connected", serverWs, server: serverInfo ?? null };
  }

  /**
   * Forward data from one WebSocket to its pair.
   * Preserves frame type (text vs binary) by using the isBinary flag.
   *
   * @param source - Source server WebSocket or logical client identity
   * @param data - Data to forward (Buffer from ws library)
   * @param isBinary - Whether the data was received as a binary frame
   */
  forward(source: object, data: Buffer, isBinary: boolean): void {
    const pair = this.pairLookup.get(source);
    if (!pair) {
      return; // Not paired, ignore
    }
    if (pair.client.key === source) clearFirstMessageTimer(pair);

    try {
      if (pair.server === source) {
        pair.client.send(data, isBinary);
      } else {
        pair.server.send(data, { binary: isBinary });
      }
    } catch {
      // Ignore send errors (connection may have closed)
    }
  }

  /**
   * Handle WebSocket close event.
   * Cleans up waiting/paired state and closes the other end if paired.
   *
   * @param ws - The WebSocket that closed
   * @param username - Username associated with this connection (if known)
   * @returns true if a pair was disconnected, false otherwise
   */
  handleClose(ws: WebSocket, username?: string): CloseResult {
    // Cancel if this was a queued client waiting for a server refill
    this.removePendingClient(ws);

    // Check if this was a waiting connection
    const waitingKey = this.findWaitingKeyForWs(ws, username);
    if (waitingKey) {
      const serverInfo = this.activeServers.get(ws) ?? null;
      const queue = this.waiting.get(waitingKey);
      if (queue) {
        const idx = queue.indexOf(ws);
        if (idx !== -1) queue.splice(idx, 1);
        if (queue.length === 0) {
          this.waiting.delete(waitingKey);
        }
      }
      this.activeServers.delete(ws);
      return { kind: "waiting_server_closed", server: serverInfo };
    }

    // Check if this was part of a pair
    const pair = this.pairLookup.get(ws);
    if (pair) {
      clearFirstMessageTimer(pair);
      const serverInfo = this.activeServers.get(pair.server) ?? null;
      this.pairs.delete(pair);
      this.pairLookup.delete(pair.server);
      this.pairLookup.delete(pair.client.key);
      this.activeServers.delete(pair.server);

      // Close the other end
      try {
        if (pair.server === ws) {
          pair.client.close(1000, "Peer disconnected");
        } else {
          pair.server.close(1000, "Peer disconnected");
        }
      } catch {
        // Ignore close errors
      }
      return {
        kind: "pair_disconnected",
        initiator: pair.server === ws ? "server" : "client",
        server: serverInfo,
      };
    }
    return { kind: "none" };
  }

  handleClientEndpointClose(clientKey: object): CloseResult {
    const pair = this.pairLookup.get(clientKey);
    if (!pair || pair.client.key !== clientKey) {
      return { kind: "none" };
    }

    clearFirstMessageTimer(pair);
    this.pairs.delete(pair);
    this.pairLookup.delete(pair.server);
    this.pairLookup.delete(pair.client.key);
    const serverInfo = this.activeServers.get(pair.server) ?? null;
    this.activeServers.delete(pair.server);
    try {
      pair.server.close(1000, "Peer disconnected");
    } catch {
      // Ignore close errors
    }
    return {
      kind: "pair_disconnected",
      initiator: "client",
      server: serverInfo,
    };
  }

  /** Release the server so it can register a fresh waiting connection. */
  private closeSilentPair(pair: Pair, username: string): void {
    if (!this.pairs.has(pair)) return;
    this.handleClientEndpointClose(pair.client.key);
    try {
      pair.client.close(1000, SILENT_PAIR_CLOSE_REASON);
    } catch {
      // Ignore close errors
    }
    this.options.onSilentPairClosed?.(username);
  }

  /**
   * Check if a WebSocket is currently paired.
   */
  isPaired(ws: WebSocket): boolean {
    return this.pairLookup.has(ws);
  }

  /**
   * Check if a WebSocket is waiting for a client.
   */
  isWaitingWs(ws: WebSocket): boolean {
    for (const queue of this.waiting.values()) {
      if (queue.includes(ws)) {
        return true;
      }
    }
    return false;
  }

  private findWaitingKeyForWs(ws: WebSocket, username?: string): string | null {
    if (username) {
      for (const [key, queue] of this.waiting.entries()) {
        if (key.startsWith(`${username}\0`) && queue.includes(ws)) {
          return key;
        }
      }
      return null;
    }

    for (const [key, queue] of this.waiting.entries()) {
      if (queue.includes(ws)) return key;
    }
    return null;
  }

  /**
   * Check if a username has a server waiting for a client.
   */
  isWaiting(
    username: string,
    channel: RelayChannel = DEFAULT_RELAY_CHANNEL,
  ): boolean {
    const queue = this.waiting.get(relayWaitKey(username, channel));
    return queue !== undefined && queue.length > 0;
  }

  /**
   * Get the number of waiting connections.
   */
  getWaitingCount(): number {
    let total = 0;
    for (const queue of this.waiting.values()) {
      total += queue.length;
    }
    return total;
  }

  /**
   * Get the number of active pairs.
   */
  getPairCount(): number {
    return this.pairs.size;
  }

  /**
   * Get all waiting usernames (for debugging/admin).
   */
  getWaitingUsernames(): string[] {
    return Array.from(
      new Set(
        Array.from(this.waiting.keys()).map((key) =>
          key.slice(0, key.indexOf("\0")),
        ),
      ),
    );
  }

  /**
   * Get all active server registrations, including paired connections.
   */
  getActiveServers(): ActiveRelayServer[] {
    return Array.from(this.activeServers.values()).sort((a, b) =>
      a.username === b.username
        ? a.channel.localeCompare(b.channel)
        : a.username.localeCompare(b.username),
    );
  }

  /**
   * Summarize active server compatibility metadata for observability.
   */
  getActiveServerSummary(): ActiveRelayServerSummary {
    const activeServers = this.getActiveServers();
    return {
      appVersions: summarizeOptionalValues(
        activeServers,
        (server) => server.appVersion ?? null,
      ),
      resumeProtocolVersions: summarizeOptionalValues(
        activeServers,
        (server) => server.resumeProtocolVersion ?? null,
      ),
      renderProtocolVersions: summarizeOptionalValues(
        activeServers,
        (server) => server.renderProtocolVersion ?? null,
      ),
      remoteCompatibilityLevels: summarizeOptionalValues(
        activeServers,
        (server) => server.remoteCompatibilityLevel ?? null,
      ),
      capabilities: summarizeCapabilities(activeServers),
    };
  }
}

function clearFirstMessageTimer(pair: Pair): void {
  if (!pair.firstMessageTimer) return;
  clearTimeout(pair.firstMessageTimer);
  pair.firstMessageTimer = undefined;
}

function clampWaitingPoolSize(value: number | undefined): number {
  if (value === undefined || !Number.isInteger(value)) {
    return DEFAULT_RELAY_WAITING_POOL_SIZE;
  }
  return Math.min(Math.max(1, value), 8);
}

function relayWaitKey(username: string, channel: RelayChannel): string {
  return `${username}\0${channel}`;
}

function summarizeOptionalValues<T extends string | number>(
  activeServers: ActiveRelayServer[],
  getValue: (server: ActiveRelayServer) => T | null,
): SummaryBucket<T>[] {
  const counts = new Map<T | null, number>();
  for (const server of activeServers) {
    const value = getValue(server);
    counts.set(value, (counts.get(value) ?? 0) + 1);
  }

  return Array.from(counts.entries())
    .map(([value, count]) => ({ value, count }))
    .sort((a, b) => {
      if (b.count !== a.count) {
        return b.count - a.count;
      }
      if (a.value === null) return 1;
      if (b.value === null) return -1;
      if (typeof a.value === "number" && typeof b.value === "number") {
        return a.value - b.value;
      }
      return String(a.value).localeCompare(String(b.value));
    });
}

function summarizeCapabilities(
  activeServers: ActiveRelayServer[],
): Array<{ capability: string; count: number }> {
  const counts = new Map<string, number>();
  for (const server of activeServers) {
    for (const capability of new Set(server.capabilities ?? [])) {
      counts.set(capability, (counts.get(capability) ?? 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .map(([capability, count]) => ({ capability, count }))
    .sort((a, b) =>
      b.count === a.count
        ? a.capability.localeCompare(b.capability)
        : b.count - a.count,
    );
}
