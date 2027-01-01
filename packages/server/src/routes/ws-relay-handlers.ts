import { RelayOutboundScheduler } from "./ws-relay-priority-queue.js";
import * as responsePolicy from "./ws-stream-policy.js";
/**
 * Shared WebSocket relay handler logic.
 *
 * This module contains the core message handling logic used by both:
 * - createWsRelayRoutes (Hono's upgradeWebSocket for direct connections)
 * - createAcceptRelayConnection (raw WebSocket for relay connections)
 *
 * The handlers are parameterized by dependencies and connection state,
 * allowing both entry points to share the same implementation.
 */

import type { HttpBindings } from "@hono/node-server";
import type {
  RelayRequest,
  RelaySpeechEvent,
  RemoteClientMessage,
  YepMessage,
} from "@yep-anywhere/shared";
import {
  BinaryFormat,
  TRANSPORT_CHUNK_PAYLOAD_MAX_BYTES,
  TransportChunkError,
  encodeJsonBytesFrame,
  encodeJsonFrame,
  encodeResponseChunkPayload,
  encodeTransportChunkFrames,
  isSrpClientHello,
  isSrpClientProof,
  isSrpSessionResume,
  isSrpSessionResumeInit,
} from "@yep-anywhere/shared";
import type { Hono } from "hono";
import {
  encryptBytesToBinaryEnvelope,
  encryptBytesToBinaryEnvelopeWithCompression,
  encryptToBinaryEnvelopeWithCompression,
} from "../crypto/index.js";
import type { AuthenticatedSrpTransportContext } from "../middleware/authenticated-transport.js";
import type { DeviceBridgeService } from "../device/DeviceBridgeService.js";
import { getLogger } from "../logging/logger.js";
import type { ProjectGlossarySubscriptionManager } from "../projects/projectGlossarySubscriptionManager.js";
import type { ProjectWorktreeSubscriptionManager } from "../projects/projectWorktreeSubscriptionManager.js";
import type {
  RemoteAccessService,
  RemoteSessionService,
} from "../remote-access/index.js";
import type {
  BrowserProfileService,
  ConnectedBrowsersService,
} from "../services/index.js";
import type { SecurityClientService } from "../services/SecurityClientService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import type { SpeechBackendRegistry } from "../services/voice/registry.js";
import type { AttachmentStagingService } from "../uploads/AttachmentStagingService.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { UploadManager } from "../uploads/manager.js";
import type {
  BusEvent,
  EventBus,
  FocusedSessionWatchManager,
} from "../watcher/index.js";
import { isPolicySrpRequired } from "./ws-auth-policy.js";
import {
  type SpeechWebSocketSession,
  createSpeechWebSocketSession,
  type SpeechWsData,
} from "./speech.js";
import {
  type HandleMessageOptions,
  decodeFrameToParsedMessage,
  routeClientMessageSafely,
} from "./ws-message-router.js";
import { cleanupConnectionState } from "./ws-relay-connection-lifecycle.js";
import type {
  ConnectionState,
  RequestResponseFrameMode,
  SendFn,
  ValidatedJsonRelayResponse,
  WSAdapter,
} from "./ws-relay-connection-state.js";
import {
  handleResponseStreamAck,
  handleResponseStreamCancel,
  streamRelayResponse,
} from "./ws-relay-response-stream.js";
import {
  handleSubscribe,
  handleUnsubscribe,
} from "./ws-relay-subscriptions.js";
import {
  type RelayUploadState,
  handleBinaryUploadChunk,
  handleStagedUploadStart,
  handleUploadChunk,
  handleUploadEnd,
  handleUploadStart,
} from "./ws-relay-uploads.js";
import {
  cancelRelayRequest,
  finishRelayRequest,
  trackRelayRequest,
} from "./ws-relay-request-cancel.js";
import {
  RELAY_RESPONSE_TOO_LARGE_ERROR,
  type RelayResponseAudience,
  readRelayResponseBody,
  relayBodyEncoding,
  relayResponseSerializationStats,
  relayedResponseHeaders,
  sendRelayResponse,
} from "./ws-relay-response-payload.js";
import {
  handleSrpHello,
  type SrpLimitedUserLookup,
  handleSrpProof,
  handleSrpResume,
  handleSrpResumeInit,
} from "./ws-srp-handlers.js";
import {
  type SubscriptionAccessTarget,
  admitSessionUpload,
  subscriptionAccessTarget,
} from "./ws-access-target.js";
import {
  clearAuthenticationDeadline,
  startAuthenticationDeadline,
} from "./ws-auth-deadline.js";
import type { RelayConnectionRegistry } from "./relay-connection-registry.js";
import { connectionIdentity } from "./ws-connection-identity.js";
import {
  hasEstablishedSrpTransport,
  tryLockWsConnectionMode,
} from "./ws-transport-auth.js";
import { parseApplicationClientMessage } from "./ws-transport-message-auth.js";

/**
 * Dependencies for relay handlers.
 */
export interface RelayHandlerDeps {
  /** The main Hono app to route requests through */
  app: Hono<{ Bindings: HttpBindings }>;
  /** Base URL for internal requests (e.g., "http://localhost:3400") */
  baseUrl: string;
  /** Supervisor for subscribing to session events */
  supervisor: Supervisor;
  /** Event bus for subscribing to activity events */
  eventBus: EventBus;
  /** Upload manager for handling file uploads */
  uploadManager: UploadManager;
  /** Attachment staging service for draft-staged uploads */
  attachmentStagingService?: AttachmentStagingService;
  /** Remote access service for SRP authentication (optional for direct, required for relay) */
  remoteAccessService?: RemoteAccessService;
  /** Limited-user SRP verifiers, selected by srp_hello identity. */
  limitedUsers?: SrpLimitedUserLookup;
  /**
   * One activity event as an authenticated identity may receive it, or null
   * when it is hidden from them.
   */
  activityEventForIdentity?: (
    username: string | null,
    event: BusEvent,
  ) => BusEvent | null;
  /**
   * Whether the authenticated identity may open this subscription or session
   * upload. Absent, any connection may subscribe; only the superuser uploads.
   * See topics/limited-users.md § Delivery v1 — Authorization.
   */
  authorizeSubscription?: (params: {
    username: string | null;
    target: SubscriptionAccessTarget;
  }) => Promise<boolean>;
  /** Remote session service for session persistence (optional for direct, required for relay) */
  remoteSessionService?: RemoteSessionService;
  /** Relayed sockets that leaving relay mode closes together. */
  relayConnections?: RelayConnectionRegistry;
  /** Registered-client continuity and security audit service. */
  securityClientService?: SecurityClientService;
  /** Durable patient queue state included in session snapshots. */
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  /** Connected browsers service for tracking WS connections (optional) */
  connectedBrowsers?: ConnectedBrowsersService;
  /** Browser profile service for tracking connection origins (optional) */
  browserProfileService?: BrowserProfileService;
  /** Focused session watch manager for per-session targeted file watching (optional) */
  focusedSessionWatchManager?: FocusedSessionWatchManager;
  /** Project glossary path subscriptions and their reference-counted watchers. */
  projectGlossarySubscriptionManager?: ProjectGlossarySubscriptionManager;
  /** Project worktree snapshots and their reference-counted watchers. */
  projectWorktreeSubscriptionManager?: ProjectWorktreeSubscriptionManager;
  /** Emulator bridge service for Android emulator streaming (optional) */
  deviceBridgeService?: DeviceBridgeService;
  /** Speech backend registry for relayed streaming STT (optional) */
  speechBackendRegistry?: SpeechBackendRegistry;
  /** Server data dir for relayed speech audio retention (optional) */
  dataDir?: string;
  /** Server settings service for relayed speech retention settings (optional) */
  serverSettingsService?: ServerSettingsService;
  /** Authenticated exact probes for bare absolute-path viewer links. */
  resolveAbsoluteFilePaths?: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
}

function sendBinaryMessage(
  ws: WSAdapter,
  connState: ConnectionState,
  message: ArrayBuffer,
): void {
  if (
    message.byteLength <= TRANSPORT_CHUNK_PAYLOAD_MAX_BYTES ||
    !connState.supportedFormats.has(BinaryFormat.TRANSPORT_CHUNK)
  ) {
    ws.send(message);
    return;
  }

  const messageId = connState.nextOutboundChunkMessageId;
  connState.nextOutboundChunkMessageId = (messageId + 1) >>> 0;
  for (const frame of encodeTransportChunkFrames(messageId, message)) {
    ws.send(frame);
  }
}

const relayJsonEncoder = new TextEncoder();

function relayResponseJsonPrefix(response: ValidatedJsonRelayResponse): string {
  const headers = response.headers
    ? `,"headers":${JSON.stringify(response.headers)}`
    : "";
  return (
    `{"type":"response","id":${JSON.stringify(response.id)},` +
    `"status":${response.status}${headers},"body":`
  );
}

function concatenateJsonBytes(
  prefix: string,
  body: Uint8Array,
  suffix: string,
): Uint8Array {
  const prefixBytes = relayJsonEncoder.encode(prefix);
  const suffixBytes = relayJsonEncoder.encode(suffix);
  const result = new Uint8Array(
    prefixBytes.byteLength + body.byteLength + suffixBytes.byteLength,
  );
  result.set(prefixBytes, 0);
  result.set(body, prefixBytes.byteLength);
  result.set(suffixBytes, prefixBytes.byteLength + body.byteLength);
  return result;
}

function isTransportMessageTooLarge(error: unknown): boolean {
  return (
    error instanceof TransportChunkError && error.code === "MESSAGE_TOO_LARGE"
  );
}

function responseTooLarge(id: string): YepMessage {
  return {
    type: "response",
    id,
    status: 413,
    headers: { "content-type": "application/json; charset=UTF-8" },
    body: { error: RELAY_RESPONSE_TOO_LARGE_ERROR, retryable: false },
  };
}

function reportSendFailure(ws: WSAdapter, error: unknown): void {
  console.warn("[WS Relay] Failed to send message, closing socket:", error);
  try {
    ws.close(1011, "Send failed");
  } catch {
    // Socket already closing/closed
  }
}

export function createSendFn(
  ws: WSAdapter,
  connState: ConnectionState,
): SendFn {
  connState.outbound ??= new RelayOutboundScheduler(ws, (error) =>
    reportSendFailure(ws, error),
  );
  const outbound = connState.outbound;
  const send: SendFn = (msg, frameMode) => {
    if (!connState.cleanupStarted)
      outbound.enqueueControl(() => emit(msg, frameMode));
  };
  const emit: SendFn = (msg, frameMode) => {
    try {
      const encryptResponse =
        frameMode?.kind === "srp_encrypted" ||
        (frameMode === undefined && hasEstablishedSrpTransport(connState));
      if (encryptResponse) {
        if (!hasEstablishedSrpTransport(connState)) {
          ws.close(1011, "SRP response key unavailable");
          return;
        }
        const seq = connState.nextOutboundSeq;
        connState.nextOutboundSeq += 1;
        const plaintext = JSON.stringify({ seq, msg });

        const supportsCompression = connState.supportedFormats.has(
          BinaryFormat.COMPRESSED_JSON,
        );
        const envelope = encryptToBinaryEnvelopeWithCompression(
          plaintext,
          connState.sessionKey,
          supportsCompression,
        );
        sendBinaryMessage(ws, connState, envelope);
        return;
      }

      const useBinaryFrames =
        frameMode?.kind === "plaintext"
          ? frameMode.useBinaryFrames
          : connState.useBinaryFrames;
      if (useBinaryFrames) {
        sendBinaryMessage(ws, connState, encodeJsonFrame(msg));
      } else {
        ws.send(JSON.stringify(msg));
      }
    } catch (err) {
      // An undeliverable response fails its own request; closing the socket
      // would also drop every other request and subscription on it.
      if (msg.type === "response" && isTransportMessageTooLarge(err)) {
        emit(responseTooLarge(msg.id), frameMode);
        return;
      }
      throw err;
    }
  };

  send.sendValidatedJsonResponse = (response, frameMode) => {
    if (!connState.cleanupStarted)
      outbound.enqueueControl(() => emitValidatedJson(response, frameMode));
  };
  const emitValidatedJson: NonNullable<SendFn["sendValidatedJsonResponse"]> = (
    response,
    frameMode,
  ) => {
    try {
      const encryptResponse =
        frameMode?.kind === "srp_encrypted" ||
        (frameMode === undefined && hasEstablishedSrpTransport(connState));
      const responsePrefix = relayResponseJsonPrefix(response);
      if (encryptResponse) {
        if (!hasEstablishedSrpTransport(connState)) {
          ws.close(1011, "SRP response key unavailable");
          return;
        }
        const seq = connState.nextOutboundSeq;
        connState.nextOutboundSeq += 1;
        const plaintext = concatenateJsonBytes(
          `{"seq":${seq},"msg":${responsePrefix}`,
          response.bodyBytes,
          "}}",
        );
        const supportsCompression = connState.supportedFormats.has(
          BinaryFormat.COMPRESSED_JSON,
        );
        const envelope = encryptBytesToBinaryEnvelopeWithCompression(
          plaintext,
          connState.sessionKey,
          supportsCompression,
        );
        sendBinaryMessage(ws, connState, envelope);
        return;
      }

      const useBinaryFrames =
        frameMode?.kind === "plaintext"
          ? frameMode.useBinaryFrames
          : connState.useBinaryFrames;
      if (useBinaryFrames) {
        const serialized = concatenateJsonBytes(
          responsePrefix,
          response.bodyBytes,
          "}",
        );
        sendBinaryMessage(ws, connState, encodeJsonBytesFrame(serialized));
      } else {
        ws.send(`${responsePrefix}${response.bodyText}}`);
      }
    } catch (error) {
      relayResponseSerializationStats.rawSendFailures += 1;
      if (isTransportMessageTooLarge(error)) {
        emit(responseTooLarge(response.id), frameMode);
        return;
      }
      throw error;
    }
  };

  send.sendResponseChunk = (requestId, bytes) => {
    if (connState.cleanupStarted || !hasEstablishedSrpTransport(connState))
      return false;
    const key = connState.sessionKey;
    return outbound.enqueueChunk(requestId, () => {
      const seq = connState.nextOutboundSeq++;
      const envelope = encryptBytesToBinaryEnvelope(
        encodeResponseChunkPayload(seq, requestId, bytes),
        BinaryFormat.RESPONSE_CHUNK,
        key,
      );
      sendBinaryMessage(ws, connState, envelope);
    });
  };

  return send;
}

function isLegacyPublicShareSessionRequest(request: RelayRequest): boolean {
  if (request.method !== "GET") return false;
  try {
    const pathname = new URL(request.path, "http://relay.internal").pathname;
    return /^\/public-api\/shares\/[^/]+$/.test(pathname);
  } catch {
    return false;
  }
}

interface AdmittedRelayRequest {
  /** Aborts when the client cancels the request or its connection closes. */
  signal: AbortSignal | undefined;
  /** An unauthenticated public share viewer's one request at a time. */
  preauthPublicShare: boolean;
  release: () => void;
}

/**
 * Takes a request's place on its connection. Null means it was refused, with
 * whatever answer or close that needs already sent.
 */
function admitRelayRequest(
  request: RelayRequest,
  send: SendFn,
  ws: WSAdapter,
  connState: ConnectionState,
  responseFrameMode: RequestResponseFrameMode,
): AdmittedRelayRequest | null {
  const preauthPublicShare =
    isPublicShareRequest(request) &&
    isPolicySrpRequired(connState.connectionPolicy) &&
    !hasEstablishedSrpTransport(connState);
  if (preauthPublicShare)
    return admitPreauthPublicShareRequest(request, ws, connState);
  if (connState.cleanupStarted) return null;

  const tracked = trackRelayRequest(connState, request.id);
  if (tracked === "duplicate") return null;
  if (tracked === "busy") {
    send(
      {
        type: "response",
        id: request.id,
        status: 503,
        body: { error: "Too many active relay requests" },
      },
      responseFrameMode,
    );
    return null;
  }
  return {
    signal: tracked?.signal,
    preauthPublicShare: false,
    release: () => {
      if (tracked) finishRelayRequest(connState, request.id);
    },
  };
}

function admitPreauthPublicShareRequest(
  request: RelayRequest,
  ws: WSAdapter,
  connState: ConnectionState,
): AdmittedRelayRequest | null {
  if (!tryLockWsConnectionMode(connState, "public_read_only")) {
    ws.close(1008, "Connection mode already selected");
    return null;
  }
  if (connState.cleanupStarted || connState.preauthPublicShareRequest) {
    cleanupConnectionState(connState);
    ws.close(1008, "Public-share requests must be sequential");
    return null;
  }
  const controller = new AbortController();
  connState.preauthPublicShareRequest = { requestId: request.id, controller };
  // The read may outlast the login deadline; an idle socket still may not.
  const hadDeadline = clearAuthenticationDeadline(connState);
  return {
    signal: controller.signal,
    preauthPublicShare: true,
    release: () => {
      if (connState.preauthPublicShareRequest?.controller === controller) {
        connState.preauthPublicShareRequest = null;
        if (hadDeadline) startAuthenticationDeadline(ws, connState);
      }
    },
  };
}

function isPublicShareRequest(request: RelayRequest): boolean {
  return request.path.startsWith("/public-api/shares/");
}

/** The HTTP request a relayed message stands for, as the app routes it. */
function internalFetchRequest(
  request: RelayRequest,
  url: URL,
  connState: ConnectionState,
  signal: AbortSignal | undefined,
): Request {
  const headers = new Headers(request.headers);
  headers.delete("Accept-Encoding");
  headers.set("X-Yep-Anywhere", "true");
  headers.set("X-Ws-Relay", "true");
  if (connState.clientVersion) {
    headers.set("X-Yep-Client-Version", connState.clientVersion);
  }
  if (request.body !== undefined) {
    headers.set("Content-Type", "application/json");
  }

  const fetchInit: RequestInit = { method: request.method, headers, signal };
  if (
    request.body !== undefined &&
    request.method !== "GET" &&
    request.method !== "DELETE"
  ) {
    fetchInit.body = JSON.stringify(request.body);
  }
  return new Request(url.toString(), fetchInit);
}

/** What a route asked to happen once its response has been sent. */
class AfterResponseWork {
  private readonly tasks: Array<() => Promise<void> | void> = [];
  private close: { code: number; reason: string } | undefined;

  defer(task: () => Promise<void> | void): void {
    this.tasks.push(task);
  }

  /** The first reason given is the one the client sees. */
  closeConnection(reason?: string): void {
    this.close ??=
      reason === undefined
        ? { code: 4004, reason: "Security client revoked" }
        : { code: 4001, reason };
  }

  async run(ws: WSAdapter, connState: ConnectionState): Promise<void> {
    if (this.close || this.tasks.length)
      await connState.outbound?.waitForControl();
    for (const task of this.tasks) {
      try {
        await task();
      } catch (error) {
        console.error("[WS Relay] After-response task failed:", error);
      }
    }
    if (this.close) ws.close(this.close.code, this.close.reason);
  }
}

/** The authenticated tunnel a request arrived on, or null outside one. */
function srpTransportContext(
  connState: ConnectionState,
  ws: WSAdapter,
  afterResponse: AfterResponseWork,
  remoteSessionService:
    | Pick<RemoteSessionService, "getResumeSessionFailure">
    | undefined,
  relayConnections: RelayConnectionRegistry | undefined,
): AuthenticatedSrpTransportContext | null {
  if (
    !hasEstablishedSrpTransport(connState) ||
    !connState.username ||
    !connState.srpPrincipal ||
    !connState.sessionId ||
    !connState.transportNonce ||
    !connState.authenticationMethod
  )
    return null;
  const ownerSessionId = connState.sessionId;
  return {
    kind: "srp",
    username: connState.username,
    principal: connState.srpPrincipal,
    sessionId: ownerSessionId,
    transportNonce: connState.transportNonce,
    authenticationMethod: connState.authenticationMethod,
    transport: connState.transport,
    connectionId: connState.connectionId,
    isActive: () =>
      !connState.cleanupStarted &&
      hasEstablishedSrpTransport(connState) &&
      connState.sessionId === ownerSessionId &&
      remoteSessionService?.getResumeSessionFailure(ownerSessionId) === null &&
      ws.isOpen?.() === true,
    ...(connState.peerAddress ? { peerAddress: connState.peerAddress } : {}),
    closeConnection: () => ws.close(4004, "Security client revoked"),
    closeAfterResponse: (reason) => {
      afterResponse.closeConnection(reason);
      connState.closesAfterResponse = true;
      relayConnections?.release(connState.connectionId);
      connState.untrackOwnerSocket?.();
    },
    deferAfterResponse: (task) => afterResponse.defer(task),
  };
}

/**
 * Handle a RelayRequest by routing it through the Hono app.
 */
export async function handleRequest(
  request: RelayRequest,
  send: SendFn,
  ws: WSAdapter,
  app: Hono<{ Bindings: HttpBindings }>,
  baseUrl: string,
  connState: ConnectionState,
  remoteSessionService?: Pick<RemoteSessionService, "getResumeSessionFailure">,
  relayConnections?: RelayConnectionRegistry,
): Promise<void> {
  const responseFrameMode: RequestResponseFrameMode =
    hasEstablishedSrpTransport(connState)
      ? { kind: "srp_encrypted" }
      : { kind: "plaintext", useBinaryFrames: connState.useBinaryFrames };
  const encrypted = responseFrameMode.kind === "srp_encrypted";
  const legacyPublicShareRequest = isLegacyPublicShareSessionRequest(request);
  const admitted = admitRelayRequest(
    request,
    send,
    ws,
    connState,
    responseFrameMode,
  );
  if (!admitted) return;
  const { signal, preauthPublicShare } = admitted;
  const afterResponse = new AfterResponseWork();

  try {
    const url = new URL(request.path, baseUrl);
    // Mark requests from authenticated websocket transport as internal auth so
    // cookie middleware does not re-challenge routed API requests.
    const response = await responsePolicy.dispatchRelay(
      request,
      internalFetchRequest(request, url, connState, signal),
      srpTransportContext(
        connState,
        ws,
        afterResponse,
        remoteSessionService,
        relayConnections,
      ),
      app,
      connState,
      encrypted && !!send.sendResponseChunk,
    );
    if (signal?.aborted) {
      void response.body?.cancel().catch(() => undefined);
      return;
    }

    const encoding = relayBodyEncoding(response, url, legacyPublicShareRequest);
    const streamedBody = responsePolicy.relayStreamBody(
      request,
      response,
      encrypted && !preauthPublicShare,
      encoding === "base64",
    );
    if (streamedBody && send.sendResponseChunk) {
      await streamRelayResponse(
        request.id,
        response,
        streamedBody,
        relayedResponseHeaders(response, request.method),
        send,
        send.sendResponseChunk,
        connState,
        responseFrameMode,
        request.stream === "connection",
        ws,
      );
      return;
    }

    let audience: RelayResponseAudience = "file";
    if (preauthPublicShare)
      audience = legacyPublicShareRequest
        ? "legacy-session"
        : "public-resource";
    const body = await readRelayResponseBody(
      request.method,
      response,
      encoding,
      audience,
      signal,
    );
    if (signal?.aborted) return;
    sendRelayResponse(
      request,
      response,
      body,
      encoding,
      audience,
      send,
      responseFrameMode,
    );
  } catch (err) {
    if (signal?.aborted) return;
    if (isPublicShareRequest(request)) {
      getLogger().error(
        `[WS Relay] Public share request failed: method=${request.method}`,
      );
    } else {
      console.error("[WS Relay] Request error:", err);
    }
    send(
      {
        type: "response",
        id: request.id,
        status: 500,
        body: { error: "Internal server error" },
      },
      responseFrameMode,
    );
  } finally {
    admitted.release();
    await afterResponse.run(ws, connState);
  }
}

function isSrpControlAttempt(parsed: unknown): parsed is {
  type: "srp_resume_init" | "srp_resume" | "srp_hello" | "srp_proof";
} {
  if (!parsed || typeof parsed !== "object") return false;
  const type = (parsed as { type?: unknown }).type;
  return (
    type === "srp_resume_init" ||
    type === "srp_resume" ||
    type === "srp_hello" ||
    type === "srp_proof"
  );
}

/**
 * Handle incoming WebSocket messages.
 * Supports both text frames (JSON) and binary frames (format byte + payload or encrypted envelope).
 */
export async function handleMessage(
  ws: WSAdapter,
  subscriptions: Map<string, () => void>,
  uploads: Map<string, RelayUploadState>,
  connState: ConnectionState,
  send: SendFn,
  data: unknown,
  deps: RelayHandlerDeps,
  options: HandleMessageOptions,
  deviceSessions?: Set<string>,
): Promise<void> {
  const {
    app,
    baseUrl,
    supervisor,
    eventBus,
    uploadManager,
    attachmentStagingService: sharedAttachmentStagingService,
    remoteAccessService,
    remoteSessionService,
    securityClientService,
    limitedUsers,
  } = deps;
  // Every decision below about whose authority this socket carries.
  const identity = connectionIdentity(connState, remoteAccessService);
  if (!identity) {
    // The request that replaced the password still has to be answered.
    if (!connState.closesAfterResponse) ws.close(4001, "Credentials changed");
    return;
  }
  const { limitedUser } = identity;
  const attachmentStagingService =
    sharedAttachmentStagingService?.forUser(limitedUser);
  const srpRequiredPolicy = isPolicySrpRequired(connState.connectionPolicy);
  const getSpeechSession = (): SpeechWebSocketSession | null => {
    if (!options.speechSessionRef) {
      send({
        type: "speech_event",
        message: {
          type: "error",
          message: "Speech relay is unavailable on this connection",
        },
      });
      return null;
    }

    if (!deps.speechBackendRegistry) {
      send({
        type: "speech_event",
        message: {
          type: "error",
          message: "Speech relay is not configured",
        },
      });
      return null;
    }

    if (!options.speechSessionRef.current) {
      options.speechSessionRef.current = createSpeechWebSocketSession(
        {
          speechBackendRegistry: deps.speechBackendRegistry,
          dataDir: deps.dataDir,
          serverSettingsService: deps.serverSettingsService,
        },
        (message) =>
          send({
            type: "speech_event",
            message: message as RelaySpeechEvent["message"],
          }),
      );
      send({
        type: "speech_event",
        message: { type: "ready" },
      });
    }

    return options.speechSessionRef.current;
  };

  // Log only the frame shape. Plaintext previews can contain bearer paths.
  // Check Buffer BEFORE Uint8Array since Buffer extends Uint8Array.
  const dataType =
    data === null
      ? "null"
      : data === undefined
        ? "undefined"
        : typeof data === "string"
          ? `string(${data.length})`
          : Buffer.isBuffer(data)
            ? `Buffer(${data.length})`
            : data instanceof ArrayBuffer
              ? `ArrayBuffer(${data.byteLength})`
              : data instanceof Uint8Array
                ? `Uint8Array(${data.length})`
                : `unknown(${typeof data})`;
  getLogger().debug(
    `[WS Relay] handleMessage: type=${dataType}, isBinary=${options.isBinary}`,
  );

  const routeClientMessage = async (msg: RemoteClientMessage): Promise<void> =>
    routeClientMessageSafely(msg, send, {
      onClientCapabilities: (capabilities) => {
        connState.supportedFormats = new Set(capabilities.formats);
        connState.clientVersion = capabilities.version ?? null;
        connState.clientCapabilityBits = capabilities.capabilityBits ?? [];
        console.log(
          `[WS Relay] Client capabilities: version=${connState.clientVersion ?? "legacy"}, formats=${[...connState.supportedFormats].map((format) => `0x${format.toString(16).padStart(2, "0")}`).join(", ")}`,
        );
      },
      onRequest: async (requestMsg) => {
        // Tunneled HTTP requests are independent: each carries its own id and
        // handleRequest owns the response. Do not await here —
        // the per-connection message queue must keep decrypt/auth/route order,
        // but a slow request (e.g. a session index revalidation behind
        // /api/sessions) must not head-of-line block later tunneled requests
        // the way it never would over plain HTTP.
        void handleRequest(
          requestMsg,
          send,
          ws,
          app,
          baseUrl,
          connState,
          remoteSessionService,
          deps.relayConnections,
        );
      },
      onRequestCancel: ({ id }) => {
        if (cancelRelayRequest(connState, id))
          handleResponseStreamCancel(connState, id);
      },
      onResponseStreamAck: (ackMsg) =>
        handleResponseStreamAck(connState, ackMsg.id, ackMsg.bytes),
      onResponseStreamCancel: (cancelMsg) =>
        handleResponseStreamCancel(connState, cancelMsg.id),
      onSubscribe: async (subscribeMsg) => {
        if (deps.authorizeSubscription) {
          const permitted = await deps.authorizeSubscription({
            username: limitedUser,
            target: subscriptionAccessTarget(subscribeMsg),
          });
          if (!permitted) {
            send({
              type: "response",
              id: subscribeMsg.subscriptionId,
              status: 403,
              body: { error: "Not permitted for this user" },
            });
            return;
          }
        }
        return handleSubscribe(
          subscriptions,
          subscribeMsg,
          send,
          supervisor,
          deps.sessionQueuePersistenceService,
          eventBus,
          connState,
          deps.focusedSessionWatchManager,
          deps.projectGlossarySubscriptionManager,
          deps.projectWorktreeSubscriptionManager,
          deps.connectedBrowsers,
          deps.browserProfileService,
          () => ws.close(4004, "Legacy browser profile revoked"),
          // A linked host path would tell a limited user that the file exists.
          limitedUser === null ? deps.resolveAbsoluteFilePaths : undefined,
          deps.activityEventForIdentity
            ? (event) =>
                (
                  deps.activityEventForIdentity as NonNullable<
                    RelayHandlerDeps["activityEventForIdentity"]
                  >
                )(limitedUser, event)
            : undefined,
          limitedUser === null
            ? undefined
            : async (folderId) =>
                (await deps.authorizeSubscription?.({
                  username: limitedUser,
                  target: {
                    kind: "scoped",
                    projectIds: [folderId],
                    sessionIds: [],
                  },
                })) ?? false,
        );
      },
      onUnsubscribe: async (unsubscribeMsg) =>
        handleUnsubscribe(subscriptions, unsubscribeMsg),
      onUploadStart: async (uploadStartMsg) => {
        const { authorizeSubscription } = deps;
        if (
          !(await admitSessionUpload(
            uploadStartMsg,
            limitedUser,
            authorizeSubscription,
            send,
          ))
        )
          return;
        await handleUploadStart(uploads, uploadStartMsg, send, uploadManager);
      },
      onStagedUploadStart: async (uploadStartMsg) =>
        handleStagedUploadStart(
          uploads,
          uploadStartMsg,
          send,
          attachmentStagingService,
        ),
      onUploadChunk: async (uploadChunkMsg) =>
        handleUploadChunk(
          uploads,
          uploadChunkMsg,
          send,
          uploadManager,
          attachmentStagingService,
        ),
      onUploadEnd: async (uploadEndMsg) =>
        handleUploadEnd(
          uploads,
          uploadEndMsg,
          send,
          uploadManager,
          attachmentStagingService,
        ),
      onPing: async (pingMsg) => send({ type: "pong", id: pingMsg.id }),
      onSpeechControl: async (speechMsg) => {
        const session = getSpeechSession();
        if (!session) return;
        session.handleMessage(JSON.stringify(speechMsg.message));
      },
      onDeviceMessage: deps.deviceBridgeService
        ? (() => {
            const bridge = deps.deviceBridgeService;
            return async (emulatorMsg: RemoteClientMessage) => {
              switch (emulatorMsg.type) {
                case "device_stream_start":
                  deviceSessions?.add(emulatorMsg.sessionId);
                  await bridge.startStream(emulatorMsg, send);
                  break;
                case "device_stream_stop":
                  deviceSessions?.delete(emulatorMsg.sessionId);
                  bridge.stopStream(emulatorMsg);
                  break;
                case "device_webrtc_answer":
                  bridge.handleAnswer(emulatorMsg);
                  break;
                case "device_ice_candidate":
                  bridge.handleICE(emulatorMsg);
                  break;
              }
            };
          })()
        : undefined,
    });

  const parsed = await decodeFrameToParsedMessage(
    ws,
    data,
    options,
    connState,
    srpRequiredPolicy,
    {
      uploads,
      send,
      uploadManager,
      attachmentStagingService,
      routeClientMessage,
      handleSpeechAudio: async (payload) => {
        const session = getSpeechSession();
        if (!session) return;
        session.handleMessage(Buffer.from(payload) as SpeechWsData);
      },
      handleBinaryUploadChunk,
    },
  );
  if (parsed === null) {
    return;
  }

  if (
    isSrpControlAttempt(parsed) &&
    !tryLockWsConnectionMode(connState, "srp")
  ) {
    ws.close(1008, "Connection mode already selected");
    return;
  }

  // Handle SRP messages first (always plaintext)
  if (isSrpSessionResumeInit(parsed)) {
    await handleSrpResumeInit(
      ws,
      connState,
      parsed,
      remoteSessionService,
      remoteAccessService,
      limitedUsers,
    );
    return;
  }

  if (isSrpSessionResume(parsed)) {
    await handleSrpResume(
      ws,
      connState,
      parsed,
      remoteSessionService,
      remoteAccessService,
      limitedUsers,
    );
    return;
  }

  if (isSrpClientHello(parsed)) {
    await handleSrpHello(
      ws,
      connState,
      parsed,
      remoteAccessService,
      limitedUsers,
    );
    return;
  }

  if (isSrpClientProof(parsed)) {
    await handleSrpProof(
      ws,
      connState,
      parsed,
      parsed.A,
      remoteSessionService,
      remoteAccessService,
      securityClientService,
    );
    return;
  }

  const msg = parseApplicationClientMessage(
    ws,
    connState,
    srpRequiredPolicy,
    parsed,
  );
  if (!msg) {
    return;
  }

  await routeClientMessage(msg);
}

/**
 * Clean up emulator streaming sessions on connection close.
 */
export function cleanupDeviceSessions(
  deviceSessions: Set<string>,
  deviceBridgeService?: DeviceBridgeService,
): void {
  if (!deviceBridgeService || deviceSessions.size === 0) return;
  for (const sessionId of deviceSessions) {
    try {
      deviceBridgeService.stopStream({
        type: "device_stream_stop",
        sessionId,
      });
    } catch (err) {
      console.error(
        `[WS Relay] Error cleaning up emulator session ${sessionId}:`,
        err,
      );
    }
  }
  deviceSessions.clear();
}
