import type {
  BinaryFormatValue,
  CapabilityBitset,
  OriginMetadata,
  YepMessage,
} from "@yep-anywhere/shared";
import type { SrpPrincipal } from "../auth/principal.js";
import type { SrpServerSession } from "../crypto/index.js";
import type { RelayOutboundScheduler } from "./ws-relay-priority-queue.js";
import type { WsTransportAuthState } from "./ws-transport-auth.js";

interface SrpTokenBucket {
  capacity: number;
  refillPerMs: number;
  tokens: number;
  lastRefillAt: number;
}

interface SrpLimiterState {
  helloBucket: SrpTokenBucket;
  blockedUntil: number;
  failedProofCount: number;
}

interface SrpConnectionLimiterState extends SrpLimiterState {
  handshakeTimeout: ReturnType<typeof setTimeout> | null;
}

/** Per-connection state for secure connections */
export interface ConnectionState extends WsTransportAuthState {
  /** Process-unique id used to bind audit clients and active socket teardown. */
  connectionId: string;
  /** SRP session during handshake */
  srpSession: SrpServerSession | null;
  srpHandshakeCurrent?: () => boolean;
  /** Long-lived base key derived from SRP/session key for resume proofs. */
  baseSessionKey: Uint8Array | null;
  /**
   * Whether this authenticated connection must use encrypted envelopes.
   * Set for SRP-authenticated connections; false for trusted local cookie auth.
   */
  requiresEncryptedMessages: boolean;
  /** Username if authenticated */
  username: string | null;
  /** Whose login `username` is; settled with it, and valid under the same proof. */
  srpPrincipal: SrpPrincipal | null;
  /** Stops tracking this socket as the owner's (RemoteAccessService). */
  untrackOwnerSocket?: () => void;
  /** Pending close of a socket that has not logged in. */
  authenticationDeadline?: ReturnType<typeof setTimeout>;
  /** A request this socket carries will close it once answered. */
  closesAfterResponse?: boolean;
  /**
   * Limited username on the cookie session that upgraded a trusted-local
   * socket, bound once at upgrade; null for the superuser or an SRP socket.
   */
  directLoginUsername: string | null;
  /** Persistent session ID for resumption (set after successful auth) */
  sessionId: string | null;
  /** Transport nonce retained for the lifetime of an established SRP socket. */
  transportNonce: string | null;
  /** Whether this SRP socket used a full password proof or resume proof. */
  authenticationMethod: "srp-full" | "srp-resume" | null;
  /** Whether the client reached this YA server directly or through the relay. */
  transport: "direct" | "relay";
  /** Direct TCP peer address; absent for relay-mediated phone/browser peers. */
  peerAddress: string | null;
  /** Whether client sent binary frames (respond with binary if true) - Phase 0 */
  useBinaryFrames: boolean;
  /** Client's supported binary formats (Phase 3 capabilities) - defaults to [0x01] */
  supportedFormats: Set<BinaryFormatValue>;
  /** Client build version learned from the first application notification. */
  clientVersion: string | null;
  /** Explicit client capability IDs not implied by clientVersion. */
  clientCapabilityBits: CapabilityBitset;
  /** Browser profile ID from SRP hello (for session tracking) */
  browserProfileId: string | null;
  /** Origin metadata from SRP hello (for session tracking) */
  originMetadata: OriginMetadata | null;
  /** Pending one-time challenge for session resume (if any) */
  pendingResumeChallenge: {
    nonce: string;
    clientNonce: string;
    sessionId: string;
    username: string;
    issuedAt: number;
  } | null;
  /** SRP rate-limit and handshake timeout state */
  srpLimiter: SrpConnectionLimiterState;
  /** Next sequence number for encrypted messages sent to the peer */
  nextOutboundSeq: number;
  /** Next identifier for a complete binary message split across transport chunks. */
  nextOutboundChunkMessageId: number;
  lastInboundSeq: number | null;
  /** One browser-tab registration shared by this socket's activity streams. */
  browserTabConnection: {
    browserProfileId: string;
    connectionId: number;
    activitySubscriptionCount: number;
  } | null;
  /** The sole unauthenticated public-share request allowed on this socket. */
  preauthPublicShareRequest: {
    requestId: string;
    controller: AbortController;
  } | null;
  cleanupStarted: boolean;
  outbound?: RelayOutboundScheduler;
  /** Streamed response bodies in flight, by request id. */
  responseStreams: Map<string, RelayResponseStreamState>;
  /** Unacknowledged bytes across native connection-window streams, including tails. */
  responseStreamBytes: number;
  responseStreamWaiters: RelayResponseStreamState[];
  responseStreamBorrowers: Set<RelayResponseStreamState>;
}

/** A streamed response body's position in the client's send window. */
export interface RelayResponseStreamState {
  /** Total body bytes the client reports having consumed. */
  ackedBytes: number;
  sentBytes: number;
  connectionWindow: boolean;
  ended: boolean;
  receiptTimer: ReturnType<typeof setTimeout> | null;
  receiptExpired: () => void;
  /** Set when the client cancels or the connection closes. */
  cancelled: boolean;
  /** Resumes a sender waiting for the window to open. */
  wake: (() => void) | null;
  /** Cancels a pending body read when the client leaves during a quiet part. */
  cancelRead: () => Promise<void>;
}

/**
 * Adapter interface for WebSocket send/close operations.
 * Both Hono's WSContext and raw ws.WebSocket can be adapted to this interface.
 * Note: Hono's WSContext.send uses Uint8Array<ArrayBuffer> (not ArrayBufferLike)
 */
export interface WSAdapter {
  isOpen?(): boolean;
  bufferedAmount?(): number;
  send(data: string | ArrayBuffer | Uint8Array<ArrayBuffer>): void;
  close(code?: number, reason?: string): void;
}

/**
 * Encryption-aware send function type.
 * Created per-connection, captures connection state for automatic encryption.
 */
export type RequestResponseFrameMode =
  | { kind: "plaintext"; useBinaryFrames: boolean }
  | { kind: "srp_encrypted" };

export interface ValidatedJsonRelayResponse {
  type: "response";
  id: string;
  status: number;
  headers?: Record<string, string>;
  bodyBytes: Uint8Array;
  bodyText: string;
}

export interface SendFn {
  (msg: YepMessage, frameMode?: RequestResponseFrameMode): void;
  /** Internal fast path; the public relay message shape stays unchanged. */
  sendValidatedJsonResponse?: (
    response: ValidatedJsonRelayResponse,
    frameMode?: RequestResponseFrameMode,
  ) => void;
  /**
   * Accepts raw body bytes for scheduled encryption and send. Returns false
   * if the socket is closed or an immediate send fails.
   * Available only on an encrypted connection.
   */
  sendResponseChunk?: (requestId: string, bytes: Uint8Array) => boolean;
}
