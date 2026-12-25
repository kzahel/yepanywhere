/**
 * Secure connection for remote access using SRP authentication and NaCl encryption.
 *
 * This implements the Connection interface but routes all traffic through
 * an encrypted WebSocket channel. Uses:
 * - SRP-6a for zero-knowledge password authentication
 * - NaCl secretbox (XSalsa20-Poly1305) for message encryption
 *
 * Protocol logic (request correlation, subscriptions, uploads) is delegated
 * to RelayProtocol, and the SRP exchange to SecureConnectionHandshake. This
 * class owns the encrypted transport and the connection's lifecycle.
 */
import type {
  DeviceServerMessage,
  GitWorktreeCoverage,
  RemoteClientMessage,
  RelayChannel,
  RelaySpeechEvent,
  SrpSessionResumeInit,
  StagedAttachmentRef,
  UploadedFile,
  YepMessage,
} from "@yep-anywhere/shared";
import {
  BinaryFormat,
  DEFAULT_RELAY_CHANNEL,
  SPEECH_RELAY_CHANNEL,
  TransportChunkError,
  TransportChunkReassembler,
  decodeResponseChunkPayload,
  encodeUploadChunkPayload,
  isBinaryData,
  isSequencedEncryptedPayload,
} from "@yep-anywhere/shared";
import { getRelayDebugEnabled } from "../../hooks/useDeveloperMode";
import { getClientVersion } from "../clientVersion";
import { debugLog } from "../diagnostics/debugLog";
import type { ConnectionManager } from "./ConnectionManager";
import { connectRelaySocket } from "./connectRelaySocket";
import { openRelayClientSocket } from "./RelayClientSocket";
import { RelayProtocol } from "./RelayProtocol";
import {
  type ConnectionState,
  SecureConnectionHandshake,
} from "./SecureConnectionHandshake";
import type { SecureConnectionSocket } from "./SecureConnectionSocket";
import { SecureConnectionSpeechSocket } from "./SecureConnectionSpeechSocket";
import {
  GRACE_FULL_SRP_PROTOCOL_VERSION,
  uint8ToBase64,
} from "./secureConnectionResumeProof";
import type {
  RelayConnectionConfig,
  RelaySocketFactory,
  SecureConnectionCallbacks,
  SessionEstablishmentKind,
  StoredSession,
} from "./secureConnectionTypes";
import { CryptoWorkerClient } from "./cryptoWorkerClient";
import { decodeJsonEnvelopePayload, generateNonce } from "./nacl-wrapper";
import { ResumeError, type ResumeFailureKind } from "./resumeErrors";
import {
  resumeGeneration,
  safeResumeEndpoint,
  retireRejectedResume,
  type ResumeScope,
} from "../rejectedResumeStorage";
import {
  emitResumeObservation,
  type ResumeObservation,
} from "../resumeDiagnostics";
import { generateUUID } from "../uuid";
import {
  type Connection,
  ConnectionReconnectingError,
  type ConnectionSpeechSocket,
  RelayReconnectRequiredError,
  type SessionSubscriptionOptions,
  type StreamHandlers,
  type Subscription,
  type UploadOptions,
  WebSocketCloseError,
} from "./types";

/** Timeout waiting for resume challenge/proof responses before rejecting resume. */
const RESUME_PHASE_TIMEOUT_MS = 5000;
const RESUME_INCOMPATIBLE_ERROR =
  "resume_incompatible: session resume unsupported by server";
const UPLOAD_BUFFER_HIGH_WATER_BYTES = 512 * 1024;
const UPLOAD_BUFFER_LOW_WATER_BYTES = 256 * 1024;
const UPLOAD_BUFFER_POLL_MS = 16;
// WebSocket readyState constants are spec-defined. Using local constants keeps
// node-environment unit tests independent of host WebSocket globals.
const WEBSOCKET_OPEN_STATE = 1;
const WEBSOCKET_CLOSED_STATE = 3;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function toUint8ArrayView(
  data: ArrayBuffer | Uint8Array | ArrayBufferView,
): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

/**
 * Secure connection to yepanywhere server using SRP + NaCl encryption.
 *
 * All traffic is authenticated and encrypted. The connection is established
 * in three phases:
 * 1. WebSocket connection
 * 2. SRP authentication handshake
 * 3. Encrypted message exchange
 */
export class SecureConnection
  extends SecureConnectionHandshake
  implements Connection
{
  readonly mode = "secure" as const;

  protected ws: SecureConnectionSocket | null = null;
  private readonly crypto = new CryptoWorkerClient();
  protected get sessionKey(): Uint8Array | null {
    return this.crypto.key;
  }
  protected set sessionKey(key: Uint8Array | null) {
    this.crypto.setKey(key);
  }
  protected connectionState: ConnectionState = "disconnected";
  private connectionPromise: Promise<void> | null = null;
  private forceReconnectPromise: Promise<void> | null = null;
  private protocol: RelayProtocol;
  private nextOutboundSeq = 0;
  private lastInboundSeq: number | null = null;
  private readonly inboundChunks = new TransportChunkReassembler();
  /**
   * Inbound messages handled so far, in arrival order. Decompression is
   * asynchronous, so without this a later uncompressed message could be
   * handled first and fail the sequence check.
   */
  private inboundQueue: Promise<void> = Promise.resolve();
  private closingQueue: Promise<void> | null = null;
  protected connectionManager: ConnectionManager | null = null;
  private externalOnPong: ((id: string) => void) | undefined;

  // Credentials for authentication
  protected username: string;
  protected password: string | null;
  protected wsUrl: string;

  // Flag indicating this connection was established via relay
  private isRelayConnection = false;

  // Relay connection details for auto-reconnect (only set for relay connections)
  private relayUrl: string | null = null;
  private relayUsername: string | null = null;
  private relayChannel: RelayChannel = DEFAULT_RELAY_CHANNEL;
  private relaySocketFactory: RelaySocketFactory | null = null;
  private socketLifetime = new AbortController(); // Aborted by close().

  // Stored session for resumption (optional)
  protected storedSession: StoredSession | null = null;
  private readonly resumeCallbacks: SecureConnectionCallbacks;
  private resumeAttemptId = generateUUID();
  private resumeStartedAt = Date.now();
  private resumePhase: ConnectionState = "connecting";
  private resumeEpoch = resumeGeneration();
  private resumeObservations: ResumeObservation[] = [];

  // Callback when session is established (for storing session data)
  protected onSessionEstablished?: (
    session: StoredSession,
    kind: SessionEstablishmentKind,
  ) => void | Promise<void>;

  // Callback when connection is lost (for UI state updates)
  private onDisconnect?: (error: Error) => void;

  // Callback when SRP authentication or resumption succeeds
  protected onAuthenticated?: () => void;

  /**
   * Create a new secure connection with password authentication.
   */
  constructor(
    wsUrl: string,
    username: string,
    password: string,
    callbacks: SecureConnectionCallbacks = {},
  ) {
    super();
    this.resumeCallbacks = callbacks;
    this.wsUrl = wsUrl;
    this.username = username;
    this.password = password;
    this.onSessionEstablished = callbacks.onSessionEstablished;
    this.onDisconnect = callbacks.onDisconnect;
    this.onAuthenticated = callbacks.onAuthenticated;

    this.protocol = new RelayProtocol(
      {
        sendMessage: (msg) => this.send(msg),
        sendUploadChunk: async (id, offset, chunk) => {
          const payload = encodeUploadChunkPayload(id, offset, chunk);
          const ws = this.ws;
          if (!ws || ws.readyState !== WEBSOCKET_OPEN_STATE) {
            throw new Error("WebSocket not connected");
          }
          await this.crypto.send(ws, {
            data: payload,
            format: BinaryFormat.BINARY_UPLOAD,
          });
          await this.waitForUploadBackpressure(ws);
        },
        ensureConnected: () => this.ensureConnected(),
        isConnected: () =>
          this.connectionState === "authenticated" &&
          this.ws?.readyState === WEBSOCKET_OPEN_STATE,
        supportsStreamedResponses: true,
      },
      {
        debugEnabled: () => getRelayDebugEnabled(),
        logPrefix: "[SecureConnection]",
      },
    );
  }

  setConnectionManager(manager: ConnectionManager | null): void {
    this.connectionManager = manager;
    this.updateProtocolPongHandler();
    this.protocol.setOnInboundEvent(
      manager
        ? (event) => {
            if (event.eventType === "heartbeat") {
              manager.recordHeartbeat();
            } else {
              manager.recordEvent();
            }
          }
        : undefined,
    );
    this.protocol.setBeginCriticalOperation(
      manager ? (label) => manager.beginCriticalOperation(label) : undefined,
    );
  }

  /**
   * Create a secure connection from a stored session.
   * Will attempt to resume the session, falling back to full SRP if the session is invalid.
   */
  static fromStoredSession(
    storedSession: StoredSession,
    password: string,
    callbacks: SecureConnectionCallbacks = {},
  ): SecureConnection {
    const conn = new SecureConnection(
      storedSession.wsUrl,
      storedSession.username,
      password,
      callbacks,
    );
    conn.storedSession = storedSession;
    conn.minimumResumeProtocolVersion =
      storedSession.resumeProtocolVersion ?? null;
    return conn;
  }

  /**
   * Create a secure connection for resume-only mode (no password fallback).
   * Will attempt to resume the session and fail if the session is invalid.
   * Use this for automatic reconnection on page load.
   */
  static forResumeOnly(
    storedSession: StoredSession,
    callbacks: SecureConnectionCallbacks = {},
  ): SecureConnection {
    const conn = new SecureConnection(
      storedSession.wsUrl,
      storedSession.username,
      "", // No password - resume only
      callbacks,
    );
    conn.storedSession = storedSession;
    conn.password = null; // Mark as resume-only
    conn.minimumResumeProtocolVersion =
      storedSession.resumeProtocolVersion ?? null;
    return conn;
  }

  /**
   * Create a secure connection for resume-only mode using an existing WebSocket.
   * Used for relay connections where we need to reconnect through the relay first,
   * then resume the SRP session on the paired socket.
   */
  static async forResumeOnlyWithSocket(
    ws: SecureConnectionSocket,
    storedSession: StoredSession,
    callbacks: SecureConnectionCallbacks = {},
    relayConfig?: RelayConnectionConfig,
  ): Promise<SecureConnection> {
    const conn = new SecureConnection(
      "", // No URL needed - socket already connected
      storedSession.username,
      "", // No password - resume only
      callbacks,
    );
    conn.ws = ws;
    conn.storedSession = storedSession;
    conn.password = null; // Mark as resume-only
    conn.minimumResumeProtocolVersion =
      storedSession.resumeProtocolVersion ?? null;
    conn.isRelayConnection = true;
    if (relayConfig) {
      conn.relayUrl = relayConfig.relayUrl;
      conn.relayUsername = relayConfig.relayUsername;
      conn.relayChannel = relayConfig.channel ?? DEFAULT_RELAY_CHANNEL;
      conn.relaySocketFactory = relayConfig.openSocket ?? null;
    }

    // Resume the session on the existing socket
    await conn.resumeOnExistingSocket();
    return conn;
  }

  /**
   * Perform session resume on an already-connected WebSocket.
   * Used by forResumeOnlyWithSocket for relay connections.
   */
  private resumeOnExistingSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WEBSOCKET_OPEN_STATE) {
        reject(new Error("WebSocket is not open"));
        return;
      }

      if (!this.storedSession) {
        reject(new Error("No stored session for resume"));
        return;
      }

      if (!this.storedSessionSupportsCurrentResume()) {
        this.connectionState = "failed";
        void this.quarantineResume("incompatible").then(() => {
          reject(
            this.makeResumeError("incompatible", RESUME_INCOMPATIBLE_ERROR),
          );
          this.ws?.close();
        });
        return;
      }

      debugLog("[SecureConnection] Resuming session on existing socket");
      this.connectionState = "connecting";

      let authResolveHandler: () => void = () => {};
      let authRejectHandler: (err: Error) => void = () => {};

      const authPromise = new Promise<void>((res, rej) => {
        authResolveHandler = res;
        authRejectHandler = rej;
      });

      const ws = this.ws;

      this.bindSocketLifecycle(ws, authRejectHandler);

      ws.onmessage = (event) => {
        armResumeTimeout();
        void this.handleSrpResumeResponse(
          event.data,
          authResolveHandler,
          authRejectHandler,
        );
      };

      let resumeTimeout: ReturnType<typeof setTimeout> | null = null;
      const armResumeTimeout = () => {
        if (resumeTimeout) {
          clearTimeout(resumeTimeout);
        }
        resumeTimeout = setTimeout(() => {
          if (
            this.connectionState !== "srp_resume_init_sent" &&
            this.connectionState !== "srp_resume_proof_sent"
          ) {
            return;
          }
          this.connectionState = "failed";
          authRejectHandler(
            this.makeResumeError(
              "timeout",
              "Session resume timed out without a server response",
            ),
          );
          ws.close();
        }, RESUME_PHASE_TIMEOUT_MS);
      };

      // Start resume handshake by requesting a nonce challenge.
      const resumeInit: SrpSessionResumeInit = {
        type: "srp_resume_init",
        identity: this.username,
        sessionId: this.storedSession.sessionId,
        clientNonce: this.startResumeAttempt(),
      };
      ws.send(JSON.stringify(resumeInit));
      this.connectionState = "srp_resume_init_sent";
      debugLog("[SecureConnection] SRP resume init sent");
      armResumeTimeout();

      authPromise
        .then(() => {
          if (resumeTimeout) clearTimeout(resumeTimeout);
          resolve();
        })
        .catch((err) => {
          if (resumeTimeout) clearTimeout(resumeTimeout);
          reject(err);
        });
    });
  }

  protected observeResume(
    event: ResumeObservation["event"],
    reason?: ResumeObservation["reason"],
  ): void {
    const observation: ResumeObservation = {
      attemptId: this.resumeAttemptId,
      mode: this.isRelayConnection ? "relay" : "direct",
      endpoint: safeResumeEndpoint(
        this.isRelayConnection
          ? (this.relayUrl ?? this.storedSession?.wsUrl ?? "")
          : (this.storedSession?.wsUrl ?? this.wsUrl),
      ),
      identity: this.username.slice(0, 256),
      relayUsername: this.relayUsername?.slice(0, 256),
      sessionId: this.storedSession?.sessionId.slice(0, 256) ?? "unknown",
      phase:
        this.connectionState === "failed"
          ? this.resumePhase
          : this.connectionState,
      event,
      reason,
      at: Date.now(),
      elapsedMs: Date.now() - this.resumeStartedAt,
      clientVersion: getClientVersion(),
      protocolVersion: this.storedSession?.resumeProtocolVersion,
    };
    if (this.connectionState !== "failed")
      this.resumePhase = this.connectionState;
    this.resumeObservations = [...this.resumeObservations, observation].slice(
      -8,
    );
    emitResumeObservation(observation);
    this.resumeCallbacks.onResumeObservation?.(observation);
  }

  protected makeResumeError(
    kind: ResumeFailureKind,
    message: string,
  ): ResumeError {
    if (this.resumeObservations.at(-1)?.event !== kind)
      this.observeResume(kind);
    return new ResumeError(kind, message);
  }

  protected async quarantineResume(
    kind: "rejected" | "incompatible",
    reason: ResumeObservation["reason"] = kind === "incompatible"
      ? "stored_protocol"
      : "server_refused",
  ): Promise<void> {
    this.observeResume(kind, reason);
    this.connectionState = this.password ? "connecting" : "failed";
    if (!this.storedSession || this.resumeCallbacks.diagnosticProbe) return;
    const scope: ResumeScope = {
      mode: this.isRelayConnection ? "relay" : "direct",
      endpoint: this.isRelayConnection
        ? (this.relayUrl ?? this.storedSession.wsUrl)
        : this.storedSession.wsUrl,
      identity: this.storedSession.username,
      relayUsername: this.isRelayConnection
        ? (this.relayUsername ?? undefined)
        : undefined,
    };
    await retireRejectedResume(
      scope,
      this.storedSession,
      this.resumeObservations,
      this.resumeEpoch,
      this.resumeCallbacks.isAttemptCurrent ?? (() => true),
    );
  }

  private startResumeAttempt(): string {
    this.resumeAttemptId = generateUUID();
    this.resumeStartedAt = Date.now();
    this.resumeObservations = [];
    this.observeResume("started");
    this.resumePhase = "srp_resume_init_sent";
    this.pendingResumeClientNonce = uint8ToBase64(generateNonce());
    this.pendingResumeServerNonce = null;
    return this.pendingResumeClientNonce;
  }

  private storedSessionSupportsCurrentResume(): boolean {
    const resumeProtocolVersion = this.storedSession?.resumeProtocolVersion;
    return (
      resumeProtocolVersion === undefined ||
      resumeProtocolVersion >= GRACE_FULL_SRP_PROTOCOL_VERSION
    );
  }

  /**
   * Ensure connection is authenticated, reconnecting if necessary.
   */
  private async ensureConnected(): Promise<void> {
    if (this.closingQueue !== null) await this.closingQueue;
    if (
      this.ws?.readyState === WEBSOCKET_OPEN_STATE &&
      this.connectionState === "authenticated"
    ) {
      return;
    }

    if (this.connectionPromise !== null) {
      return this.connectionPromise;
    }

    const attempt = this.connectAndAuthenticate();
    this.connectionPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectionPromise === attempt) this.connectionPromise = null;
    }
  }

  private bindSocketLifecycle(
    ws: SecureConnectionSocket,
    reject: (error: Error) => void,
  ): void {
    ws.onerror = (event) => console.error("[SecureConnection] Error:", event);
    ws.onclose = (event) => void this.handleSocketClose(ws, event, reject);
  }

  private async handleSocketClose(
    ws: SecureConnectionSocket,
    event: CloseEvent,
    reject: (error: Error) => void,
  ): Promise<void> {
    const closeError = new WebSocketCloseError(event.code, event.reason);
    if (this.ws !== ws) return reject(closeError);
    debugLog("[SecureConnection] Closed:", event.code, event.reason);
    const wasAuthenticated = this.connectionState === "authenticated";
    const key = this.sessionKey;
    if (wasAuthenticated && key) {
      // The socket is already closed for writes. Finish handling frames it delivered.
      ws.onclose = null;
      ws.onmessage = null;
      this.closingQueue = this.inboundQueue;
      await this.closingQueue;
      if (this.ws !== ws || this.sessionKey !== key) return reject(closeError);
    }
    this.ws = null;
    this.sessionKey = null;
    this.srpSession = null;
    this.pendingResumeClientNonce = null;
    this.pendingResumeServerNonce = null;
    this.resetSequenceState();

    this.protocol.rejectAllPending(closeError);
    if (!wasAuthenticated) {
      this.connectionState = "failed";
      reject(closeError);
    } else {
      this.connectionState = "disconnected";
      this.connectionManager?.handleClose(closeError);
      this.onDisconnect?.(closeError);
    }

    this.protocol.notifySubscriptionsClosed(closeError);
  }

  /**
   * Connect to the WebSocket server and perform SRP authentication.
   */
  private connectAndAuthenticate(): Promise<void> {
    return new Promise((resolve, reject) => {
      // Relay connections need to go through the relay again
      if (this.isRelayConnection) {
        if (this.relayUrl && this.relayUsername && this.storedSession) {
          debugLog(
            "[SecureConnection] Relay connection dropped, attempting auto-reconnect",
          );
          this.reconnectThroughRelay()
            .then(resolve)
            .catch((err) => {
              console.error(
                "[SecureConnection] Relay auto-reconnect failed:",
                err,
              );
              reject(
                new RelayReconnectRequiredError(
                  err instanceof Error ? err : new Error(String(err)),
                ),
              );
            });
          return;
        }
        debugLog(
          "[SecureConnection] Cannot reconnect relay connection (missing config or session)",
        );
        reject(
          new RelayReconnectRequiredError(
            new Error("Missing relay config or stored session"),
          ),
        );
        return;
      }

      debugLog("[SecureConnection] Connecting to", this.wsUrl);
      this.connectionState = "connecting";

      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      ws.binaryType = "arraybuffer";

      let authResolveHandler: () => void = () => {};
      let authRejectHandler: (err: Error) => void = () => {};

      const authPromise = new Promise<void>((res, rej) => {
        authResolveHandler = res;
        authRejectHandler = rej;
      });
      let resumeTimeout: ReturnType<typeof setTimeout> | null = null;

      const clearResumeTimeout = () => {
        if (resumeTimeout) {
          clearTimeout(resumeTimeout);
          resumeTimeout = null;
        }
      };

      const armResumeTimeout = () => {
        clearResumeTimeout();
        resumeTimeout = setTimeout(() => {
          if (
            this.connectionState !== "srp_resume_init_sent" &&
            this.connectionState !== "srp_resume_proof_sent"
          ) {
            return;
          }

          if (this.password) {
            this.observeResume("timeout");
            debugLog(
              "[SecureConnection] Session resume timed out, falling back to full SRP",
            );
            this.storedSession = null;
            this.startFullSrpHandshake(authRejectHandler).catch((err) => {
              this.connectionState = "failed";
              authRejectHandler(
                err instanceof Error ? err : new Error(String(err)),
              );
              ws.close();
            });
            return;
          }

          this.connectionState = "failed";
          authRejectHandler(
            this.makeResumeError(
              "timeout",
              "Session resume timed out without a server response",
            ),
          );
          ws.close();
        }, RESUME_PHASE_TIMEOUT_MS);
      };

      ws.onopen = async () => {
        debugLog("[SecureConnection] WebSocket connected");
        this.ws = ws;

        try {
          if (this.storedSession) {
            if (this.storedSessionSupportsCurrentResume()) {
              const resumeInit: SrpSessionResumeInit = {
                type: "srp_resume_init",
                identity: this.username,
                sessionId: this.storedSession.sessionId,
                clientNonce: this.startResumeAttempt(),
              };
              ws.send(JSON.stringify(resumeInit));
              this.connectionState = "srp_resume_init_sent";
              debugLog("[SecureConnection] SRP resume init sent");
              armResumeTimeout();
              return;
            }

            await this.quarantineResume("incompatible");
            if (!this.password) {
              this.connectionState = "failed";
              authRejectHandler(
                this.makeResumeError("incompatible", RESUME_INCOMPATIBLE_ERROR),
              );
              ws.close();
              return;
            }

            debugLog(
              "[SecureConnection] Stored session uses an old resume protocol; starting full SRP",
            );
            this.storedSession = null;
          }

          await this.startFullSrpHandshake(authRejectHandler);
        } catch (err) {
          console.error("[SecureConnection] Connection error:", err);
          this.connectionState = "failed";
          authRejectHandler(
            err instanceof Error ? err : new Error(String(err)),
          );
          ws.close();
        }
      };

      this.bindSocketLifecycle(ws, authRejectHandler);

      ws.onmessage = async (event) => {
        if (
          this.connectionState === "srp_resume_init_sent" ||
          this.connectionState === "srp_resume_proof_sent"
        ) {
          armResumeTimeout();
          await this.handleSrpResumeResponse(
            event.data,
            authResolveHandler,
            authRejectHandler,
          );
        } else if (this.connectionState === "srp_hello_sent") {
          await this.handleSrpChallenge(
            event.data,
            authResolveHandler,
            authRejectHandler,
          );
        } else if (this.connectionState === "srp_proof_sent") {
          await this.handleSrpVerify(
            event.data,
            authResolveHandler,
            authRejectHandler,
          );
        } else if (this.connectionState === "authenticated") {
          this.enqueueInboundMessage(event.data);
        }
      };

      const timeout = setTimeout(() => {
        if (this.connectionState !== "authenticated") {
          ws.close();
          this.connectionState = "failed";
          reject(new Error("Connection timeout"));
        }
      }, 30000);

      authPromise
        .then(() => {
          clearResumeTimeout();
          clearTimeout(timeout);
          resolve();
        })
        .catch((err) => {
          clearResumeTimeout();
          clearTimeout(timeout);
          reject(err);
        });
    });
  }

  /** Reconnect through relay server and resume SRP session. */
  private async reconnectThroughRelay(): Promise<void> {
    if (!this.relayUrl || !this.relayUsername || !this.storedSession) {
      throw new Error("Missing relay config or stored session for reconnect");
    }

    debugLog("[SecureConnection] Connecting to relay:", this.relayUrl);
    this.connectionState = "connecting";

    const lifetime = this.socketLifetime.signal;
    const ws = await connectRelaySocket(
      this.relayUrl,
      this.relayUsername,
      this.relayChannel,
      this.relaySocketFactory ?? openRelayClientSocket,
      lifetime,
    );
    if (lifetime.aborted) ws.close(); // close() ran after the helper's check.
    lifetime.throwIfAborted();

    ws.onmessage = null;
    ws.onclose = null;
    ws.onerror = null;
    this.ws = ws;
    await this.resumeOnExistingSocket();
  }

  protected enqueueInboundMessage(data: unknown): void {
    // An earlier decrypt can finish after a reconnect replaces the queue.
    const key = this.sessionKey;
    this.inboundQueue = this.inboundQueue
      .then(() =>
        key === this.sessionKey ? this.handleMessage(data) : undefined,
      )
      .catch(() => undefined);
  }

  /**
   * Handle incoming WebSocket messages (after authentication).
   */
  private async handleMessage(data: unknown): Promise<void> {
    const key = this.sessionKey;
    if (!key) {
      console.warn("[SecureConnection] No session key for decryption");
      return;
    }

    let decrypted: string | null = null;

    if (isBinaryData(data)) {
      try {
        const completeMessage = this.inboundChunks.acceptFrame(data);
        if (!completeMessage) return;
        const envelope = await this.crypto.decrypt(completeMessage);
        if (key !== this.sessionKey) return;
        if (!envelope) {
          console.warn("[SecureConnection] Failed to decrypt binary envelope");
          return;
        }
        if (envelope.format === BinaryFormat.RESPONSE_CHUNK) {
          const chunk = decodeResponseChunkPayload(envelope.payload);
          if (!this.acceptInboundSequence(chunk.seq)) return;
          this.protocol.handleResponseChunk(chunk.requestId, chunk.data);
          return;
        }
        decrypted = await decodeJsonEnvelopePayload(
          envelope.format,
          envelope.payload,
        );
      } catch (err) {
        if (key !== this.sessionKey) return;
        console.warn("[SecureConnection] Binary envelope error:", err);
        if (err instanceof TransportChunkError) {
          this.ws?.close(4005, "Invalid transport chunk sequence");
        }
        return;
      }
    } else if (typeof data === "string") {
      console.warn(
        "[SecureConnection] Received text message after auth; binary encrypted envelope required",
      );
      this.ws?.close(4005, "Binary encrypted message required");
      return;
    } else {
      console.warn("[SecureConnection] Ignoring unknown message type");
      return;
    }

    if (key !== this.sessionKey) return;
    let msg: YepMessage;
    try {
      const payload = JSON.parse(decrypted);
      if (isSequencedEncryptedPayload(payload)) {
        if (!this.acceptInboundSequence(payload.seq)) return;
        msg = payload.msg as YepMessage;
      } else {
        console.warn("[SecureConnection] Missing/invalid encrypted sequence");
        this.ws?.close(4004, "Invalid sequence");
        return;
      }
    } catch {
      console.warn(
        "[SecureConnection] Failed to parse decrypted message:",
        decrypted,
      );
      return;
    }

    this.protocol.routeMessage(msg);
  }

  /**
   * Accepts the next inbound encrypted sequence number, closing the socket on
   * a replayed or reordered one. JSON messages and raw response chunks share
   * the server's one counter.
   */
  private acceptInboundSequence(seq: number): boolean {
    if (this.lastInboundSeq !== null && seq <= this.lastInboundSeq) {
      console.warn(
        `[SecureConnection] Replay/old sequence rejected: seq=${seq}, last=${this.lastInboundSeq}`,
      );
      this.ws?.close(4004, "Replay detected");
      return false;
    }
    this.lastInboundSeq = seq;
    return true;
  }

  /**
   * Send an encrypted message over the WebSocket.
   */
  protected send(msg: RemoteClientMessage): void {
    if (!this.ws || this.ws.readyState !== WEBSOCKET_OPEN_STATE) {
      throw new Error("WebSocket not connected");
    }
    if (!this.sessionKey) throw new Error("Not authenticated");
    const plaintext = JSON.stringify({ seq: this.nextOutboundSeq, msg });
    this.nextOutboundSeq += 1;
    void this.crypto.send(this.ws, plaintext);
  }

  async openSpeechSocket(): Promise<ConnectionSpeechSocket> {
    if (!this.relayUrl || !this.relayUsername || !this.storedSession) {
      throw new Error("Speech relay requires an active relayed session");
    }

    const ws = await connectRelaySocket(
      this.relayUrl,
      this.relayUsername,
      SPEECH_RELAY_CHANNEL,
    );

    let socket: SecureConnectionSpeechSocket | null = null;
    const connection = await SecureConnection.forResumeOnlyWithSocket(
      ws,
      this.storedSession,
      { onDisconnect: (error) => socket?.handleDisconnect(error) },
      {
        relayUrl: this.relayUrl,
        relayUsername: this.relayUsername,
        channel: SPEECH_RELAY_CHANNEL,
      },
    );
    socket = new SecureConnectionSpeechSocket(connection);
    return socket;
  }

  sendSpeechControlMessage(message: unknown): void {
    this.send({ type: "speech_control", message });
  }

  sendSpeechAudioFrame(data: ArrayBuffer | Uint8Array | ArrayBufferView): void {
    if (!this.ws || this.ws.readyState !== WEBSOCKET_OPEN_STATE) {
      throw new Error("WebSocket not connected");
    }
    void this.crypto.send(this.ws, {
      data: Uint8Array.from(toUint8ArrayView(data)),
      format: BinaryFormat.SPEECH_AUDIO,
    });
  }

  onSpeechEvent(
    handler: (message: RelaySpeechEvent["message"]) => void,
  ): () => void {
    return this.protocol.onSpeechEvent(handler);
  }

  getSpeechSocketReadyState(): number {
    return this.ws?.readyState ?? WEBSOCKET_CLOSED_STATE;
  }

  getSpeechSocketBufferedAmount(): number {
    return (this.ws?.bufferedAmount ?? 0) + this.crypto.bufferedBytes;
  }

  protected resetSequenceState(): void {
    this.nextOutboundSeq = 0;
    this.lastInboundSeq = null;
    this.inboundChunks.reset();
    this.inboundQueue = Promise.resolve();
    this.closingQueue = null;
  }

  async fetch<T>(path: string, init?: RequestInit): Promise<T> {
    return this.protocol.fetch<T>(path, init);
  }

  async fetchBlob(path: string): Promise<Blob> {
    return this.protocol.fetchBlob(path);
  }

  async fetchResponse(path: string, init?: RequestInit): Promise<Response> {
    return this.protocol.fetchResponse(path, init);
  }

  async fetchStream(
    path: string,
    init?: { signal?: AbortSignal | null; headers?: HeadersInit },
  ): Promise<Response> {
    return this.protocol.fetchStream(path, init);
  }

  subscribeSession(
    sessionId: string,
    handlers: StreamHandlers,
    lastEventId?: string,
    options?: SessionSubscriptionOptions,
  ): Subscription {
    return this.protocol.subscribeSession(
      sessionId,
      handlers,
      lastEventId,
      options,
    );
  }

  subscribeActivity(handlers: StreamHandlers): Subscription {
    return this.protocol.subscribeActivity(handlers);
  }

  subscribeGlossary(projectId: string, handlers: StreamHandlers): Subscription {
    return this.protocol.subscribeGlossary(projectId, handlers);
  }

  subscribeWorktree(
    projectId: string,
    coverage: GitWorktreeCoverage,
    handlers: StreamHandlers,
  ): Subscription {
    return this.protocol.subscribeWorktree(projectId, coverage, handlers);
  }

  subscribeSessionWatch(
    sessionId: string,
    handlers: StreamHandlers,
    options?: {
      projectId?: string;
      provider?: string;
    },
  ): Subscription {
    return this.protocol.subscribeSessionWatch(sessionId, handlers, options);
  }

  async upload(
    projectId: string,
    sessionId: string,
    file: File,
    options?: UploadOptions,
  ): Promise<UploadedFile> {
    return this.protocol.upload(projectId, sessionId, file, options);
  }

  async uploadStagedAttachment(
    file: File,
    options?: UploadOptions & { batchId?: string },
  ): Promise<StagedAttachmentRef> {
    return this.protocol.uploadStagedAttachment(file, options);
  }

  /**
   * Send a keepalive ping to verify the connection is alive.
   */
  sendPing(id: string): void {
    this.protocol.sendPing(id);
  }

  /**
   * Register a callback for pong responses.
   */
  setOnPong(cb: (id: string) => void): void {
    this.externalOnPong = cb;
    this.updateProtocolPongHandler();
  }

  private updateProtocolPongHandler(): void {
    const manager = this.connectionManager;
    const externalOnPong = this.externalOnPong;
    this.protocol.setOnPong(
      manager || externalOnPong
        ? (id) => {
            manager?.receivePong(id);
            externalOnPong?.(id);
          }
        : undefined,
    );
  }

  sendMessage(msg: RemoteClientMessage): void {
    this.send(msg);
  }

  onDeviceMessage(handler: (msg: DeviceServerMessage) => void): () => void {
    return this.protocol.onDeviceMessage(handler);
  }

  private async waitForUploadBackpressure(
    ws: SecureConnectionSocket,
  ): Promise<void> {
    if (ws !== this.ws || ws.readyState !== WEBSOCKET_OPEN_STATE) {
      throw new Error("WebSocket not connected");
    }
    if (ws.bufferedAmount <= UPLOAD_BUFFER_HIGH_WATER_BYTES) return;

    while (
      ws.readyState === WEBSOCKET_OPEN_STATE &&
      ws.bufferedAmount > UPLOAD_BUFFER_LOW_WATER_BYTES
    ) {
      await wait(UPLOAD_BUFFER_POLL_MS);
    }

    if (ws.readyState !== WEBSOCKET_OPEN_STATE) {
      throw new Error("WebSocket not connected");
    }
  }

  /**
   * Close the secure connection.
   */
  close(): void {
    this.socketLifetime.abort();
    this.socketLifetime = new AbortController();
    this.protocol.close();

    this.sessionKey = null;
    this.srpSession = null;
    this.connectionState = "disconnected";
    this.resetSequenceState();

    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  /**
   * Force reconnection of the underlying WebSocket.
   * ConnectionManager handles re-subscription; this just tears down and rebuilds the transport.
   */
  async forceReconnect(): Promise<void> {
    if (this.forceReconnectPromise !== null) {
      return this.forceReconnectPromise;
    }

    const promise = this.performForceReconnect();
    this.forceReconnectPromise = promise;
    try {
      await promise;
    } finally {
      if (this.forceReconnectPromise === promise) {
        this.forceReconnectPromise = null;
      }
    }
  }

  private async performForceReconnect(): Promise<void> {
    debugLog(
      `[SecureConnection] Force reconnecting... wsState=${this.ws?.readyState}, connState=${this.connectionState}, isRelay=${this.isRelayConnection}`,
    );

    const activeConnectionAttempt = this.connectionPromise;
    if (activeConnectionAttempt && !this.closingQueue) {
      // A lazy fetch/subscribe recovery is already rebuilding the same secure
      // transport. Let it finish so forceReconnect does not orphan its promise.
      try {
        await activeConnectionAttempt;
        return;
      } catch {
        // The active recovery failed; fall through to a forced reconnect.
      }
    }

    if (this.ws) {
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.ws.onmessage = null;
      this.ws.close();
      this.ws = null;
    }
    this.sessionKey = null;
    this.resetSequenceState();

    const reconnectError = new ConnectionReconnectingError();
    this.protocol.rejectAllPending(reconnectError);
    // Force all stream handlers (activity/session) to transition closed so
    // higher-level consumers can re-subscribe after authentication resumes.
    this.protocol.notifySubscriptionsClosed(reconnectError);

    // Reset connection state but keep session info for resumption
    this.connectionState = "disconnected";
    this.connectionPromise = null;

    await this.ensureConnected();
    debugLog(
      `[SecureConnection] Force reconnect complete, connState=${this.connectionState}`,
    );
  }

  /**
   * Check if the connection is authenticated.
   */
  isAuthenticated(): boolean {
    return this.connectionState === "authenticated" && this.sessionKey !== null;
  }

  /**
   * Connect using an existing WebSocket that's already connected through a relay.
   * Skips WebSocket creation and goes straight to SRP authentication.
   */
  static async connectWithExistingSocket(
    ws: SecureConnectionSocket,
    username: string,
    password: string,
    callbacks: SecureConnectionCallbacks = {},
    relayConfig?: RelayConnectionConfig,
  ): Promise<SecureConnection> {
    const conn = new SecureConnection(
      "", // No URL needed - socket already connected
      username,
      password,
      callbacks,
    );
    conn.ws = ws;
    conn.isRelayConnection = true;
    if (relayConfig) {
      conn.relayUrl = relayConfig.relayUrl;
      conn.relayUsername = relayConfig.relayUsername;
      conn.relayChannel = relayConfig.channel ?? DEFAULT_RELAY_CHANNEL;
      conn.relaySocketFactory = relayConfig.openSocket ?? null;
    }
    ws.binaryType = "arraybuffer";

    await conn.authenticateOnExistingSocket();
    return conn;
  }

  /**
   * Perform SRP authentication on an already-connected WebSocket.
   */
  private authenticateOnExistingSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!this.ws || this.ws.readyState !== WEBSOCKET_OPEN_STATE) {
        reject(new Error("WebSocket is not open"));
        return;
      }

      debugLog("[SecureConnection] Authenticating on existing socket");
      this.connectionState = "connecting";

      let authResolveHandler: () => void = () => {};
      let authRejectHandler: (err: Error) => void = () => {};

      const authPromise = new Promise<void>((res, rej) => {
        authResolveHandler = res;
        authRejectHandler = rej;
      });

      const ws = this.ws;

      this.bindSocketLifecycle(ws, authRejectHandler);

      ws.onmessage = async (event) => {
        if (this.connectionState === "srp_hello_sent") {
          await this.handleSrpChallenge(
            event.data,
            authResolveHandler,
            authRejectHandler,
          );
        } else if (this.connectionState === "srp_proof_sent") {
          await this.handleSrpVerify(
            event.data,
            authResolveHandler,
            authRejectHandler,
          );
        } else if (this.connectionState === "authenticated") {
          this.enqueueInboundMessage(event.data);
        }
      };

      // Start SRP handshake (no session resume for relay connections)
      this.startFullSrpHandshake(authRejectHandler).catch((err) => {
        console.error("[SecureConnection] SRP handshake error:", err);
        this.connectionState = "failed";
        authRejectHandler(err instanceof Error ? err : new Error(String(err)));
        ws.close();
      });

      const timeout = setTimeout(() => {
        if (this.connectionState !== "authenticated") {
          ws.close();
          this.connectionState = "failed";
          reject(new Error("Authentication timeout"));
        }
      }, 30000);

      authPromise
        .then(() => {
          clearTimeout(timeout);
          resolve();
        })
        .catch((err) => {
          clearTimeout(timeout);
          reject(err);
        });
    });
  }
}
