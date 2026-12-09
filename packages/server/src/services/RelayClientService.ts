/**
 * RelayClientService manages the connection from a yepanywhere server to a relay server.
 *
 * The relay enables phone clients to connect to yepanywhere servers behind NAT.
 * This service:
 * - Maintains a persistent "waiting" connection to the relay
 * - Handles registration with the relay using username and installId
 * - Detects when the connection is "claimed" by a phone client
 * - Hands off claimed connections to the WebSocket relay handler
 * - Automatically reconnects with exponential backoff
 */

import {
  DEFAULT_RELAY_CHANNEL,
  RELAY_WAITING_POOL_CAPABILITY,
  SPEECH_RELAY_CHANNEL,
  type RelayChannel,
  type RelayServerRegister,
  type RelayServerChannelRegister,
  type RelayServerRejected,
  isRelayServerRegistered,
  isRelayServerRejected,
} from "@yep-anywhere/shared";
import { WebSocket } from "ws";
import { getLogger } from "../logging/logger.js";
import { MAX_INBOUND_WEBSOCKET_MESSAGE_BYTES } from "../websocketLimits.js";

export interface RelayClientConfig {
  /** A separate peer registration narrows parsing without changing browser sockets. */
  maxInboundMessageBytes?: number;
  strictPeerHandoff?: boolean;
  /** WebSocket URL of the relay server (e.g., wss://relay.yepanywhere.com/ws) */
  relayUrl: string;
  /** Username to register with the relay */
  username: string;
  /** Installation ID for ownership verification */
  installId: string;
  /** Relay channel. Omit for the default app channel. */
  channel?: RelayChannel;
  /** Optional app version for relay observability. */
  appVersion?: string;
  /** Optional session resume protocol version for relay observability. */
  resumeProtocolVersion?: number;
  /** Optional future render protocol version for relay observability. */
  renderProtocolVersion?: number;
  /** Optional hosted remote UI/server compatibility level for relay observability. */
  remoteCompatibilityLevel?: number;
  /** Optional server capabilities for relay observability. */
  capabilities?: string[];
  /**
   * Called when a connection is claimed by a phone client.
   * The first message (SRP init) is passed along with the WebSocket.
   * @param ws - The WebSocket connection
   * @param firstMessage - The first message from the phone client
   * @param isBinary - Whether the first message was a binary frame
   */
  onRelayConnection: (
    ws: WebSocket,
    firstMessage: Buffer,
    isBinary: boolean,
  ) => unknown;
  /** Called when connection status changes (for UI updates) */
  onStatusChange?: (status: RelayClientStatus) => void;
}

export type RelayClientStatus =
  | "disconnected"
  | "connecting"
  | "registering"
  | "waiting"
  | "rejected";

export interface RelayClientState {
  status: RelayClientStatus;
  /** Error message if status is "rejected" */
  error?: string;
  /** Number of consecutive reconnection attempts */
  reconnectAttempts: number;
}

/**
 * Exponential backoff calculator for reconnection delays.
 */
class ExponentialBackoff {
  private attempts = 0;

  constructor(
    private readonly initialDelay: number = 1000,
    private readonly maxDelay: number = 60_000,
    private readonly multiplier: number = 2,
  ) {}

  /**
   * Get the next delay and increment the attempt counter.
   */
  next(): number {
    const delay = Math.min(
      this.initialDelay * this.multiplier ** this.attempts,
      this.maxDelay,
    );
    this.attempts++;
    return delay;
  }

  /**
   * Reset the backoff counter (call on successful connection).
   */
  reset(): void {
    this.attempts = 0;
  }

  /**
   * Get current attempt count for status reporting.
   */
  getAttempts(): number {
    return this.attempts;
  }
}

/** Keepalive configuration */
const PING_INTERVAL_MS = 30_000; // Send ping every 30 seconds
const PONG_TIMEOUT_MS = 10_000; // Expect pong within 10 seconds
const BATTERY_PONG_TIMEOUT_MS = 5_000;

export type RelayKeepaliveProfile = "default" | "battery";

function readKeepaliveProfile(): RelayKeepaliveProfile {
  const value = process.env.YEP_RELAY_KEEPALIVE_PROFILE ?? "default";
  if (value === "default" || value === "battery") return value;
  throw new Error("YEP_RELAY_KEEPALIVE_PROFILE must be default or battery");
}

const MAX_WAITING_POOL_SIZE = 4;

interface WaitingSlotKeepalive {
  pingInterval: ReturnType<typeof setInterval> | null;
  pongTimeout: ReturnType<typeof setTimeout> | null;
  lastPingTime: number | null;
  pendingPong: Buffer | null;
}

export class RelayClientService {
  /** Registered sockets currently waiting on the relay, each with its keepalive state. */
  private waitingSockets = new Map<WebSocket, WaitingSlotKeepalive>();
  /** Sockets currently connecting/registering, mapped to any registration deadline timer. */
  private connectingSockets = new Map<
    WebSocket,
    ReturnType<typeof setTimeout> | null
  >();
  private targetPoolSize = 1;
  private backoff: ExponentialBackoff;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private pingSequence = 0;
  private state: RelayClientState = {
    status: "disconnected",
    reconnectAttempts: 0,
  };
  private enabled = false;
  private config: RelayClientConfig | null = null;

  constructor(
    private readonly keepaliveProfile: RelayKeepaliveProfile = readKeepaliveProfile(),
  ) {
    this.backoff = new ExponentialBackoff(1000, 60_000, 2);
  }

  /**
   * Configure and start the relay client.
   * Call this when relay settings are updated.
   */
  start(config: RelayClientConfig): void {
    if (
      config.maxInboundMessageBytes !== undefined &&
      (!Number.isInteger(config.maxInboundMessageBytes) ||
        config.maxInboundMessageBytes < 1 ||
        config.maxInboundMessageBytes > MAX_INBOUND_WEBSOCKET_MESSAGE_BYTES)
    )
      throw new Error(
        "Relay message ceiling must be a positive integer within the existing maximum",
      );
    // Stop any existing connection
    this.stop();

    this.config = config;
    this.enabled = true;
    this.connect();
  }

  /**
   * Stop the relay client and disconnect.
   */
  stop(): void {
    this.enabled = false;
    this.targetPoolSize = 1;
    this.clearReconnectTimer();

    for (const [ws, timer] of this.connectingSockets.entries()) {
      if (timer) clearTimeout(timer);
      if (this.config?.strictPeerHandoff) ws.terminate();
      else ws.close();
    }
    this.connectingSockets.clear();

    for (const [ws, keepalive] of this.waitingSockets.entries()) {
      this.clearSlotKeepalive(keepalive);
      if (this.config?.strictPeerHandoff) ws.terminate();
      else ws.close();
    }
    this.waitingSockets.clear();

    this.updateState({ status: "disconnected", reconnectAttempts: 0 });
  }

  /**
   * Get the current connection state.
   */
  getState(): RelayClientState {
    return { ...this.state };
  }

  /**
   * Check if the relay client is enabled and configured.
   */
  isEnabled(): boolean {
    return this.enabled && this.config !== null;
  }

  /**
   * Update the relay URL without changing other settings.
   * Reconnects if already connected.
   */
  updateRelayUrl(relayUrl: string): void {
    if (!this.config) return;
    this.start({ ...this.config, relayUrl });
  }

  /**
   * Update the username without changing other settings.
   * Reconnects if already connected.
   */
  updateUsername(username: string): void {
    if (!this.config) return;
    this.start({ ...this.config, username });
  }

  private fillPool(): void {
    if (!this.enabled || !this.config) return;
    while (
      this.waitingSockets.size + this.connectingSockets.size <
      this.targetPoolSize
    ) {
      this.connect();
    }
  }

  private registrationCapabilities(): string[] | undefined {
    const configured = this.config?.capabilities;
    if (this.config?.strictPeerHandoff) {
      return configured;
    }
    if (!configured || configured.length === 0) {
      return [RELAY_WAITING_POOL_CAPABILITY];
    }
    return configured.includes(RELAY_WAITING_POOL_CAPABILITY)
      ? configured
      : [...configured, RELAY_WAITING_POOL_CAPABILITY];
  }

  private connect(): void {
    if (!this.enabled || !this.config) return;

    if (this.waitingSockets.size === 0) {
      this.updateState({ status: "connecting" });
    }

    try {
      const ws = new WebSocket(this.config.relayUrl, {
        maxPayload: Math.min(
          this.config.maxInboundMessageBytes ??
            MAX_INBOUND_WEBSOCKET_MESSAGE_BYTES,
          MAX_INBOUND_WEBSOCKET_MESSAGE_BYTES,
        ),
        ...(this.config.strictPeerHandoff
          ? { perMessageDeflate: false, handshakeTimeout: 10_000 }
          : {}),
      });
      this.connectingSockets.set(ws, null);

      ws.on("open", () => {
        this.handleOpen(ws);
      });

      ws.on("message", (data: Buffer, isBinary: boolean) => {
        this.handleMessage(ws, data, isBinary);
      });

      ws.on("close", (code?: number, reason?: Buffer) => {
        this.handleClose(ws, code, reason?.toString());
      });

      ws.on("error", (error: Error) => {
        this.handleError(ws, error);
      });

      ws.on("pong", (data: Buffer) => {
        this.handlePong(ws, data);
      });
    } catch (error) {
      console.error("[RelayClient] Failed to create WebSocket:", error);
      this.scheduleReconnect();
    }
  }

  private handleOpen(ws: WebSocket): void {
    if (!this.connectingSockets.has(ws) || !this.config) return;

    console.log(`[RelayClient] Connected to relay: ${this.config.relayUrl}`);
    if (this.waitingSockets.size === 0) {
      this.updateState({ status: "registering" });
    }

    // Send registration message
    const channel = this.config.channel ?? DEFAULT_RELAY_CHANNEL;
    const capabilities = this.registrationCapabilities();
    const register =
      channel === SPEECH_RELAY_CHANNEL
        ? ({
            type: "server_register_channel",
            channel,
            username: this.config.username,
            installId: this.config.installId,
            appVersion: this.config.appVersion,
            resumeProtocolVersion: this.config.resumeProtocolVersion,
            renderProtocolVersion: this.config.renderProtocolVersion,
            remoteCompatibilityLevel: this.config.remoteCompatibilityLevel,
            capabilities,
          } satisfies RelayServerChannelRegister)
        : ({
            type: "server_register",
            username: this.config.username,
            installId: this.config.installId,
            appVersion: this.config.appVersion,
            resumeProtocolVersion: this.config.resumeProtocolVersion,
            renderProtocolVersion: this.config.renderProtocolVersion,
            remoteCompatibilityLevel: this.config.remoteCompatibilityLevel,
            capabilities,
          } satisfies RelayServerRegister);
    if (this.config.strictPeerHandoff) {
      const registrationTimer = setTimeout(() => {
        if (this.connectingSockets.has(ws)) ws.terminate();
      }, 10_000);
      registrationTimer.unref();
      this.connectingSockets.set(ws, registrationTimer);
    }
    ws.send(JSON.stringify(register));
  }

  private handleMessage(ws: WebSocket, data: Buffer, isBinary: boolean): void {
    const isConnecting = this.connectingSockets.has(ws);
    const isWaiting = this.waitingSockets.has(ws);
    if (!isConnecting && !isWaiting) return;
    if (this.config?.strictPeerHandoff && isWaiting) {
      this.handleClaimed(ws, data, isBinary);
      return;
    }

    // If it's a binary frame, it's the first message from a phone client
    // (after pairing, relay forwards messages with preserved frame types)
    if (isBinary) {
      if (this.config?.strictPeerHandoff) {
        ws.close(1008, "Invalid registration response");
        return;
      }
      this.handleClaimed(ws, data, true);
      return;
    }

    // Text frame - could be relay protocol or first message from phone client
    const str = data.toString("utf-8");

    // Try to parse as JSON for relay protocol messages
    let parsed: unknown;
    try {
      parsed = JSON.parse(str);
    } catch {
      if (this.config?.strictPeerHandoff) {
        ws.close(1008, "Invalid registration response");
        return;
      }
      // Not valid JSON - shouldn't happen for relay protocol. Incoming frames
      // can contain credentials, so only log framing metadata.
      getLogger().warn(
        `[RelayClient] Received non-JSON text frame (${data.length} bytes)`,
      );
      return;
    }

    // Handle relay protocol responses
    if (isRelayServerRegistered(parsed)) {
      if (!isConnecting) return;
      this.clearConnectingSlot(ws);
      console.log(
        `[RelayClient] Registered with relay as: ${this.config?.username} (${this.config?.channel ?? DEFAULT_RELAY_CHANNEL})`,
      );
      // Transition from connecting to waiting
      const keepalive: WaitingSlotKeepalive = {
        pingInterval: null,
        pongTimeout: null,
        lastPingTime: null,
        pendingPong: null,
      };
      this.waitingSockets.set(ws, keepalive);
      if (
        !this.config?.strictPeerHandoff &&
        typeof parsed.waitingPoolSize === "number" &&
        Number.isInteger(parsed.waitingPoolSize) &&
        parsed.waitingPoolSize >= 1
      ) {
        this.targetPoolSize = Math.min(
          parsed.waitingPoolSize,
          MAX_WAITING_POOL_SIZE,
        );
      }
      this.backoff.reset();
      this.updateState({ status: "waiting", reconnectAttempts: 0 });
      // Start keepalive pings for this waiting connection
      this.startKeepalive(ws, keepalive);
      // Fill any remaining standby slots advertised by the relay
      this.fillPool();
      return;
    }

    if (isRelayServerRejected(parsed)) {
      if (!isConnecting) return;
      this.clearConnectingSlot(ws);
      this.handleRejection(ws, parsed);
      return;
    }

    if (this.config?.strictPeerHandoff) {
      ws.close(1008, "Invalid registration response");
      return;
    }

    // Unknown JSON message type - this is the first message from a phone client
    // (e.g., SRP hello). Pass as Buffer with isBinary=false since it's a text frame.
    // Relay switches to passthrough mode after pairing.
    this.handleClaimed(ws, data, false);
  }

  private handleRejection(ws: WebSocket, msg: RelayServerRejected): void {
    getLogger().warn(`[RelayClient] Registration rejected: ${msg.reason}`);

    // A rejected peer registration has no channel owner or close deadline.
    if (this.config?.strictPeerHandoff) ws.terminate();
    else ws.close();

    if (msg.reason === "username_taken") {
      // Permanent error - don't reconnect
      this.updateState({
        status: "rejected",
        error: `Username "${this.config?.username}" is already registered by another server`,
      });
      // Disable auto-reconnect for this error
      this.enabled = false;
    } else if (msg.reason === "invalid_username") {
      // Permanent error - username format is wrong
      this.updateState({
        status: "rejected",
        error: `Invalid username format: "${this.config?.username}"`,
      });
      this.enabled = false;
    } else {
      // Unknown rejection reason - try to reconnect
      this.scheduleReconnect();
    }
  }

  private handleClaimed(
    ws: WebSocket,
    firstMessage: Buffer,
    isBinary: boolean,
  ): void {
    const isConnecting = this.connectingSockets.has(ws);
    const keepalive = this.waitingSockets.get(ws);
    if ((!isConnecting && !keepalive) || !this.config) {
      return;
    }

    console.log(
      `[RelayClient] Connection claimed by phone client (${this.config.channel ?? DEFAULT_RELAY_CHANNEL}), firstMessage: Buffer(${firstMessage.length}), isBinary: ${isBinary}`,
    );

    // Release this connection from registration/waiting ownership before handoff.
    if (isConnecting) {
      this.clearConnectingSlot(ws);
    }
    if (keepalive) {
      this.clearSlotKeepalive(keepalive);
      this.waitingSockets.delete(ws);
    }

    // Remove all listeners before handoff - the new handler will attach its own
    // This prevents duplicate message processing
    ws.removeAllListeners();

    // Hand off to the WebSocket relay handler with frame type info. A peer
    // admission refusal uses the existing backoff instead of a claim loop.
    if (this.config.strictPeerHandoff) {
      try {
        if (
          this.config.onRelayConnection(ws, firstMessage, isBinary) === false
        ) {
          this.scheduleReconnect();
          return;
        }
      } catch {
        ws.on("error", () => {});
        ws.terminate();
        this.scheduleReconnect();
        return;
      }
    } else this.config.onRelayConnection(ws, firstMessage, isBinary);

    // Immediately replenish the waiting pool
    this.fillPool();
  }

  private handleClose(ws: WebSocket, code?: number, reason?: string): void {
    // Only handle close for connections we're managing
    // Claimed connections are handed off and managed elsewhere
    if (this.connectingSockets.has(ws)) {
      this.clearConnectingSlot(ws);
      console.log("[RelayClient] Connecting socket closed");
      this.scheduleReconnect();
      return;
    }

    const keepalive = this.waitingSockets.get(ws);
    if (keepalive) {
      console.log(
        `[RelayClient] Connection closed (code ${code}${reason ? `: ${reason}` : ""})`,
      );
      this.clearSlotKeepalive(keepalive);
      this.waitingSockets.delete(ws);
      this.scheduleReconnect();
      return;
    }

    // Not our connection (either claimed or already replaced), ignore
  }

  private handleError(ws: WebSocket, error: Error): void {
    // Only log errors for connections we're managing
    if (!this.waitingSockets.has(ws) && !this.connectingSockets.has(ws)) return;

    console.error("[RelayClient] WebSocket error:", error.message);
    // Close event will trigger reconnection
  }

  private scheduleReconnect(): void {
    if (!this.enabled) return;

    this.clearReconnectTimer();

    const delay = this.backoff.next();
    const attempts = this.backoff.getAttempts();

    console.log(
      `[RelayClient] Reconnecting in ${delay}ms (attempt ${attempts})`,
    );
    if (this.waitingSockets.size === 0) {
      this.updateState({
        status: "disconnected",
        reconnectAttempts: attempts,
      });
    }

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.fillPool();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private clearConnectingSlot(ws: WebSocket): void {
    const timer = this.connectingSockets.get(ws);
    if (timer) clearTimeout(timer);
    this.connectingSockets.delete(ws);
  }

  private updateState(updates: Partial<RelayClientState>): void {
    const newState = { ...this.state, ...updates };

    // Only notify if status changed
    if (
      newState.status !== this.state.status ||
      newState.error !== this.state.error
    ) {
      this.state = newState;
      this.config?.onStatusChange?.(newState.status);
    } else {
      this.state = newState;
    }
  }

  /**
   * Start sending keepalive pings to detect dead connections.
   * This is essential for detecting when the connection dies due to
   * network changes (e.g., laptop sleep/wake).
   */
  private startKeepalive(ws: WebSocket, keepalive: WaitingSlotKeepalive): void {
    this.clearSlotKeepalive(keepalive);

    keepalive.pingInterval = setInterval(() => {
      if (!this.waitingSockets.has(ws)) return;
      if (this.keepaliveProfile === "battery") {
        // The pending probe owns its deadline, including a delayed callback.
        if (!keepalive.pongTimeout) this.sendBatteryPing(ws, keepalive);
        return;
      }
      // Check for wall-clock drift (system was likely asleep)
      const now = Date.now();
      if (
        keepalive.lastPingTime !== null &&
        now - keepalive.lastPingTime > PING_INTERVAL_MS * 2
      ) {
        console.log(
          `[RelayClient] Detected clock drift (${now - keepalive.lastPingTime}ms since last ping), connection likely stale`,
        );
        this.handleKeepaliveTimeout(ws);
        return;
      }

      keepalive.lastPingTime = now;

      // Send ping
      try {
        ws.ping();
      } catch {
        // Ping failed, connection is dead
        console.log("[RelayClient] Ping failed, connection dead");
        this.handleKeepaliveTimeout(ws);
        return;
      }

      // Set pong timeout
      keepalive.pongTimeout = setTimeout(() => {
        console.log("[RelayClient] Pong timeout, connection dead");
        this.handleKeepaliveTimeout(ws);
      }, PONG_TIMEOUT_MS);
    }, PING_INTERVAL_MS);
  }

  /** Probe liveness after a scheduling gap instead of discarding a live socket. */
  private sendBatteryPing(
    ws: WebSocket,
    keepalive: WaitingSlotKeepalive,
  ): void {
    if (!this.waitingSockets.has(ws)) return;
    const sentAt = Date.now();
    const payload = Buffer.from(String(++this.pingSequence));
    keepalive.pendingPong = payload;
    try {
      ws.ping(payload);
    } catch {
      this.handleKeepaliveTimeout(ws);
      return;
    }
    keepalive.pongTimeout = setTimeout(() => {
      keepalive.pongTimeout = null;
      if (Date.now() - sentAt > BATTERY_PONG_TIMEOUT_MS * 2) {
        // Sleep/stalls can delay the deadline too. Give a fresh probe its own
        // bounded budget; a pong for the previous probe cannot satisfy it.
        this.sendBatteryPing(ws, keepalive);
        return;
      }
      this.handleKeepaliveTimeout(ws);
    }, BATTERY_PONG_TIMEOUT_MS);
  }

  private clearSlotKeepalive(keepalive: WaitingSlotKeepalive): void {
    if (keepalive.pingInterval) {
      clearInterval(keepalive.pingInterval);
      keepalive.pingInterval = null;
    }
    if (keepalive.pongTimeout) {
      clearTimeout(keepalive.pongTimeout);
      keepalive.pongTimeout = null;
    }
    keepalive.lastPingTime = null;
    keepalive.pendingPong = null;
  }

  /**
   * Handle pong response from the relay.
   */
  private handlePong(ws: WebSocket, data: Buffer): void {
    // Only handle pong for a waiting connection
    const keepalive = this.waitingSockets.get(ws);
    if (!keepalive) return;
    if (
      this.keepaliveProfile === "battery" &&
      !keepalive.pendingPong?.equals(data)
    )
      return;

    // Clear the pong timeout
    if (keepalive.pongTimeout) {
      clearTimeout(keepalive.pongTimeout);
      keepalive.pongTimeout = null;
    }
    keepalive.pendingPong = null;
  }

  /**
   * Handle keepalive timeout - close and reconnect.
   */
  private handleKeepaliveTimeout(ws: WebSocket): void {
    const keepalive = this.waitingSockets.get(ws);
    if (!keepalive) return;
    this.clearSlotKeepalive(keepalive);
    this.waitingSockets.delete(ws);

    try {
      ws.close();
    } catch {
      // Ignore close errors
    }

    // Reconnect immediately (reset backoff since this wasn't a network error)
    this.backoff.reset();
    this.scheduleReconnect();
  }
}
