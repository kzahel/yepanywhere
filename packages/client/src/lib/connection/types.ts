import { NativeOperationError } from "../nativeTransportBridge";
import { getResumeError } from "./resumeErrors";
import type {
  DeviceServerMessage,
  GitWorktreeCoverage,
  RemoteClientMessage,
  StagedAttachmentRef,
  UploadedFile,
} from "@yep-anywhere/shared";

/**
 * WebSocket close codes that indicate non-retryable errors.
 * The client should not attempt to reconnect for these codes.
 */
const NON_RETRYABLE_CLOSE_CODES = [
  4001, // Authentication required
  4003, // Forbidden (invalid origin)
] as const;

/**
 * Custom error for WebSocket close events that preserves the close code and reason.
 */
export class WebSocketCloseError extends Error {
  readonly code: number;
  readonly reason: string;

  constructor(code: number, reason: string) {
    const message = reason || `WebSocket closed with code ${code}`;
    super(message);
    this.name = "WebSocketCloseError";
    this.code = code;
    this.reason = reason;
  }

  /**
   * Check if this error indicates a non-retryable condition.
   */
  isNonRetryable(): boolean {
    return (NON_RETRYABLE_CLOSE_CODES as readonly number[]).includes(this.code);
  }
}

/**
 * Error thrown when a relay connection needs to be re-established through the relay.
 * This happens when the WebSocket drops and SecureConnection tries to auto-reconnect,
 * but it was originally connected via relay (wsUrl = "relay://").
 */
export class RelayReconnectRequiredError extends Error {
  /** The underlying error that caused the reconnection to fail */
  override readonly cause?: Error;

  constructor(cause?: Error) {
    // Use a user-friendly message based on the underlying cause
    const message = formatRelayReconnectError(cause);
    super(message);
    this.name = "RelayReconnectRequiredError";
    this.cause = cause;
  }

  /**
   * Check if this relay error is non-retryable (terminal).
   * Terminal errors won't resolve by retrying (e.g., unknown user, missing config).
   * Transient errors (timeouts, network issues, server_offline) should be retried.
   */
  isNonRetryable(): boolean {
    const resume = getResumeError(this);
    if (resume) return !resume.retryable;
    if (!this.cause) return false;
    const msg = this.cause.message.toLowerCase();
    if (msg.includes("unknown_username")) return true;
    if (msg.includes("missing relay config")) return true;
    return false;
  }
}

/**
 * Format a user-friendly error message for relay reconnection failures.
 */
function formatRelayReconnectError(cause?: Error): string {
  if (!cause) {
    return "Connection lost. Please try again.";
  }

  const msg = cause.message.toLowerCase();

  // Timeout errors - server is unreachable
  if (
    msg.includes("timeout") ||
    msg.includes("timed out") ||
    msg.includes("waiting for server")
  ) {
    return "Couldn't reach the server. Make sure your computer is turned on and connected to the internet.";
  }

  // Connection errors - network issue
  if (
    msg.includes("connection error") ||
    msg.includes("connection closed") ||
    msg.includes("failed to connect")
  ) {
    return "Connection failed. Check your internet connection and try again.";
  }

  // Server offline (relay knows about the user but server isn't connected)
  if (msg.includes("server_offline") || msg.includes("not connected")) {
    return "Server is offline. Make sure your server is running and connected to the relay.";
  }

  // Default fallback
  return "Connection lost. Please try again.";
}

/**
 * Rejection used when a transport tears its socket down to reconnect.
 *
 * The request never reached a server verdict, so this is a transport
 * lifecycle event rather than a request failure: idempotent reads re-issue
 * themselves on the new socket, and feature panels defer to the connection
 * indicator instead of reporting the churn as their own error.
 */
export class ConnectionReconnectingError extends Error {
  constructor(message = "Connection reconnecting") {
    super(message);
    this.name = "ConnectionReconnectingError";
  }
}

/** Whether a rejection came from the transport cycling its own socket. */
export function isConnectionReconnectingError(
  error: unknown,
): error is ConnectionReconnectingError {
  return error instanceof ConnectionReconnectingError;
}

/**
 * Error for subscription-level failures (e.g., 404 "No active process for session").
 * Distinguished from transport-level errors so callers can decide whether to retry.
 */
export class SubscriptionError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "SubscriptionError";
    this.status = status;
  }
}

/**
 * Check if an error is non-retryable (retrying won't help).
 */
export function isNonRetryableError(error: unknown): boolean {
  if (error instanceof NativeOperationError)
    return (
      error.code === "INVALID_MESSAGE" ||
      error.code === "REAUTHENTICATION_REQUIRED"
    );
  const resume = getResumeError(error);
  if (resume) return !resume.retryable;
  // Relay errors: only non-retryable if the cause is terminal (e.g., unknown username).
  // Transient causes (timeouts, network issues) are retryable via ConnectionManager backoff.
  if (error instanceof RelayReconnectRequiredError) {
    return error.isNonRetryable();
  }
  // Subscription 4xx errors (e.g., 404 "No active process") won't resolve by retrying.
  // The activity stream will trigger a fresh subscription when the process starts.
  if (
    error instanceof SubscriptionError &&
    error.status >= 400 &&
    error.status < 500
  ) {
    return true;
  }
  return error instanceof WebSocketCloseError && error.isNonRetryable();
}

/**
 * Handle for an active event subscription.
 */
export interface Subscription {
  /** Stop receiving events and close the connection */
  close(): void;
}

/**
 * Handlers for stream events (session or activity).
 */
export interface StreamHandlers {
  /** Called for each event with type, optional ID, and data */
  onEvent: (
    eventType: string,
    eventId: string | undefined,
    data: unknown,
  ) => void;
  /** Called when connection opens */
  onOpen?: () => void;
  /** Called on error (will attempt reconnect for recoverable errors) */
  onError?: (error: Error) => void;
  /** Called when stream ends. Error is provided if transport closed unexpectedly. */
  onClose?: (error?: Error) => void;
}

export interface SessionSubscriptionOptions {
  /** Whether this subscriber wants live provider deltas (default: true). */
  wantsLiveDeltas?: boolean;
  /** Whether this subscriber wants running tool calls' live output (default: true). */
  wantsLiveToolOutput?: boolean;
}

export interface ConnectionSpeechSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  onopen: (() => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  onerror: ((event?: unknown) => void) | null;
  onclose: (() => void) | null;
  send(data: string | ArrayBuffer | Uint8Array | ArrayBufferView): void;
  close(): void;
}

/**
 * Options for file upload.
 */
export interface UploadOptions {
  /** Progress callback with bytes uploaded so far */
  onProgress?: (bytesUploaded: number) => void;
  /** AbortSignal for cancellation */
  signal?: AbortSignal;
  /** Chunk size in bytes (default 64KB) */
  chunkSize?: number;
  /** Image dimensions of the actual uploaded file, if known */
  imageDimensions?: {
    width: number;
    height: number;
  };
}

/**
 * Transport callbacks injected by the owning connection class.
 * These abstract the difference between plain WS and encrypted WS.
 */
export interface RelayTransport {
  sendMessage(msg: RemoteClientMessage): void;
  sendUploadChunk(
    uploadId: string,
    offset: number,
    chunk: Uint8Array,
  ): void | Promise<void>;
  ensureConnected(): Promise<void>;
  isConnected(): boolean;
  /** Release an abandoned request through the native bridge. */
  cancelRequest?(id: string): void;
  /** A local native bridge can retire intent even while its server socket is down. */
  cancelSubscription?(id: string): void;
  /**
   * Whether this transport delivers streamed response chunks to
   * `handleResponseChunk`. Only then does a request ask to be streamed.
   */
  readonly supportsStreamedResponses?: boolean;
}

/**
 * Connection abstraction for client-server communication.
 *
 * Implementations:
 * - WebSocketConnection: Multiplexes everything over a single WebSocket (localhost subscriptions)
 * - SecureConnection: Multiplexes everything over encrypted WebSocket (remote/relay)
 *
 * The interface abstracts HTTP requests, WebSocket subscriptions, and file uploads
 * so they can be routed through different transports.
 */
export interface Connection {
  /** Connection mode identifier */
  readonly mode: "direct" | "secure";

  /**
   * Make a JSON API request.
   *
   * @param path - Request path (e.g., "/sessions")
   * @param init - Fetch options (method, body, headers, etc.)
   * @returns Parsed JSON response
   * @throws Error with status property on HTTP errors
   */
  fetch<T>(path: string, init?: RequestInit): Promise<T>;
  /** Preserve available relay headers and conditional-GET status. */
  fetchResponse(path: string, init?: RequestInit): Promise<Response>;

  /**
   * Fetch binary data (images, files) and return as Blob.
   *
   * @param path - Request path (e.g., "/projects/.../upload/image.png")
   * @returns Blob containing the binary data
   * @throws Error on HTTP errors
   */
  fetchBlob(path: string): Promise<Blob>;

  /**
   * GET a file body as a Response whose body streams in as it arrives, for a
   * connection that can deliver it in pieces. Rejects for an error status.
   */
  fetchStream?(
    path: string,
    init?: { signal?: AbortSignal | null; headers?: HeadersInit },
  ): Promise<Response>;

  /**
   * Subscribe to session events via WebSocket.
   *
   * Events include: message, status, connected, error, complete, heartbeat,
   * markdown-augment, pending, edit-augment, session-id-changed, etc.
   *
   * @param sessionId - Session to subscribe to
   * @param handlers - Event callbacks
   * @param lastEventId - Resume from this event ID (optional)
   * @returns Subscription handle with close() method
   */
  subscribeSession(
    sessionId: string,
    handlers: StreamHandlers,
    lastEventId?: string,
    options?: SessionSubscriptionOptions,
  ): Subscription;

  /**
   * Subscribe to activity events via WebSocket.
   *
   * Events include: file-change, session-status-changed, session-created,
   * session-updated, session-seen, process-state-changed, etc.
   *
   * @param handlers - Event callbacks
   * @returns Subscription handle with close() method
   */
  subscribeActivity(handlers: StreamHandlers): Subscription;

  /** Subscribe to one project's glossary path snapshot and later changes. */
  subscribeGlossary(projectId: string, handlers: StreamHandlers): Subscription;

  /** Subscribe to one project's worktree snapshot and revisioned deltas. */
  subscribeWorktree(
    projectId: string,
    coverage: GitWorktreeCoverage,
    handlers: StreamHandlers,
  ): Subscription;

  /**
   * Subscribe to focused file-change events for a specific session file.
   *
   * Used by session detail UI for non-owned sessions to get reliable, targeted
   * updates without depending on broad activity-tree file watching behavior.
   *
   * @param sessionId - Session to watch
   * @param handlers - Event callbacks
   * @param options - Optional project/provider hints for server-side resolution
   * @returns Subscription handle with close() method
   */
  subscribeSessionWatch(
    sessionId: string,
    handlers: StreamHandlers,
    options?: {
      projectId?: string;
      provider?: string;
    },
  ): Subscription;

  /**
   * Upload a file to a session.
   *
   * @param projectId - Project ID (URL-encoded format)
   * @param sessionId - Session ID
   * @param file - File to upload
   * @param options - Upload options (progress, abort signal)
   * @returns Uploaded file metadata
   */
  upload(
    projectId: string,
    sessionId: string,
    file: File,
    options?: UploadOptions,
  ): Promise<UploadedFile>;

  /**
   * Upload a file to draft attachment staging.
   *
   * @param file - File to stage
   * @param options - Upload options plus optional existing draft batch ID
   * @returns Staged attachment metadata safe to persist in a draft envelope
   */
  uploadStagedAttachment(
    file: File,
    options?: UploadOptions & { batchId?: string },
  ): Promise<StagedAttachmentRef>;

  /**
   * Force reconnection of the underlying transport.
   * Useful when the connection may have gone stale (e.g., mobile wake from sleep).
   * Optional - only SecureConnection implements this.
   */
  forceReconnect?(): Promise<void>;

  /**
   * Send a raw protocol message (bypassing REST).
   * Used for emulator signaling messages.
   * Optional - only WebSocket-based connections support this.
   */
  sendMessage?(msg: RemoteClientMessage): void;

  /**
   * Register a handler for emulator signaling messages from the server.
   * Returns an unsubscribe function.
   * Optional - only WebSocket-based connections support this.
   */
  onDeviceMessage?(handler: (msg: DeviceServerMessage) => void): () => void;

  /**
   * Open a dedicated WebSocket-shaped speech transport.
   * Optional - relay SecureConnection implements this with a separate secure
   * relay channel.
   */
  openSpeechSocket?(): Promise<ConnectionSpeechSocket>;
}
