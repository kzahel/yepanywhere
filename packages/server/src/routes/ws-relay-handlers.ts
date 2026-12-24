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
  TRANSPORT_REASSEMBLY_MAX_BYTES,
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
import {
  LEGACY_PUBLIC_SHARE_RELAY_MAX_BYTES as PUBLIC_SHARE_RELAY_LIMIT_BYTES,
  LEGACY_PUBLIC_SHARE_RESPONSE_CHUNK_MAX_BYTES,
} from "../services/PublicShareService.js";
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
  cancelOversizedResponseBody,
  readResponseBody,
} from "./ws-relay-response-body.js";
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
import { limitedIdentityForConnection } from "./ws-connection-identity.js";
import {
  hasEstablishedSrpTransport,
  tryLockWsConnectionMode,
} from "./ws-transport-auth.js";
import { parseApplicationClientMessage } from "./ws-transport-message-auth.js";

export const LEGACY_PUBLIC_SHARE_RELAY_MAX_BYTES =
  PUBLIC_SHARE_RELAY_LIMIT_BYTES;
export { LEGACY_PUBLIC_SHARE_RESPONSE_CHUNK_MAX_BYTES };

function isJsonMediaType(contentType: string): boolean {
  const mediaType = contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

const relayJsonDecoder = new TextDecoder("utf-8", { fatal: true });

function parseRelayJsonBody(
  bytes: Uint8Array,
): { valid: true; text: string; value: unknown } | { valid: false } {
  try {
    const text = relayJsonDecoder.decode(bytes);
    return { valid: true, text, value: JSON.parse(text) };
  } catch {
    return { valid: false };
  }
}

export interface RelayResponseSerializationStats {
  eligibleJsonResponses: number;
  rawFastPathHits: number;
  rawBodyBytes: number;
  fallbackResponses: number;
  invalidJsonFallbacks: number;
  unsupportedSenderFallbacks: number;
  rawSendFailures: number;
}

const relayResponseSerializationStats: RelayResponseSerializationStats = {
  eligibleJsonResponses: 0,
  rawFastPathHits: 0,
  rawBodyBytes: 0,
  fallbackResponses: 0,
  invalidJsonFallbacks: 0,
  unsupportedSenderFallbacks: 0,
  rawSendFailures: 0,
};

export function relayResponseSerializationDiagnostics(): RelayResponseSerializationStats {
  return { ...relayResponseSerializationStats };
}

export const __relayResponseSerializationTest = {
  reset(): void {
    for (const key of Object.keys(relayResponseSerializationStats) as Array<
      keyof RelayResponseSerializationStats
    >) {
      relayResponseSerializationStats[key] = 0;
    }
  },
};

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

/**
 * Largest file body relayed as one response. A relayed file arrives whole in
 * one transport message, so a body past the reassembly limit cannot be
 * delivered; refusing it before reading also bounds what the server buffers.
 */
export const RELAY_BINARY_RESPONSE_MAX_BYTES = TRANSPORT_REASSEMBLY_MAX_BYTES;

const RELAY_RESPONSE_TOO_LARGE_ERROR =
  "This file is too large to transfer over a relay connection; open Yep Anywhere directly to download it";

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

/** Media types relayed as base64 bytes rather than decoded as text. */
function isRelayBinaryMediaType(contentType: string): boolean {
  return (
    contentType.startsWith("image/") ||
    contentType.startsWith("audio/") ||
    contentType.startsWith("video/") ||
    contentType.startsWith("font/") ||
    contentType === "application/pdf" ||
    contentType === "application/octet-stream"
  );
}

function declaredResponseExceedsLimit(
  response: Response,
  maxBytes: number,
): boolean {
  const contentLength = response.headers.get("Content-Length");
  if (!contentLength || !/^\d+$/.test(contentLength)) return false;
  return Number(contentLength) > maxBytes;
}

/** The response headers a relayed response carries to the client. */
function relayedResponseHeaders(response: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of response.headers.entries()) {
    const normalizedKey = key.toLowerCase();
    if (
      normalizedKey.startsWith("x-") ||
      normalizedKey === "content-type" ||
      normalizedKey === "content-range" ||
      normalizedKey === "accept-ranges" ||
      normalizedKey === "etag" ||
      normalizedKey === "location" ||
      normalizedKey === "server-timing"
    ) {
      headers[key] = value;
    }
  }
  return headers;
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
): Promise<void> {
  const responseFrameMode: RequestResponseFrameMode =
    hasEstablishedSrpTransport(connState)
      ? { kind: "srp_encrypted" }
      : { kind: "plaintext", useBinaryFrames: connState.useBinaryFrames };
  const legacyPublicShareRequest = isLegacyPublicShareSessionRequest(request);
  const publicShareRequest = request.path.startsWith("/public-api/shares/");
  const preauthPublicShareCandidate =
    publicShareRequest &&
    isPolicySrpRequired(connState.connectionPolicy) &&
    !hasEstablishedSrpTransport(connState);
  const isPreauthPublicShareRequest =
    preauthPublicShareCandidate &&
    tryLockWsConnectionMode(connState, "public_read_only");
  if (preauthPublicShareCandidate && !isPreauthPublicShareRequest) {
    ws.close(1008, "Connection mode already selected");
    return;
  }

  const trackedRequest =
    isPreauthPublicShareRequest || connState.cleanupStarted
      ? undefined
      : trackRelayRequest(connState, request.id);
  if (trackedRequest === "duplicate") return;
  if (trackedRequest === "busy") {
    send(
      {
        type: "response",
        id: request.id,
        status: 503,
        body: { error: "Too many active relay requests" },
      },
      responseFrameMode,
    );
    return;
  }
  let preauthController: AbortController | null = null;
  if (isPreauthPublicShareRequest) {
    if (connState.cleanupStarted || connState.preauthPublicShareRequest) {
      cleanupConnectionState(connState);
      ws.close(1008, "Public-share requests must be sequential");
      return;
    }
    preauthController = new AbortController();
    connState.preauthPublicShareRequest = {
      requestId: request.id,
      controller: preauthController,
    };
  }

  if (connState.cleanupStarted) return;
  const signal = (preauthController ?? trackedRequest)?.signal;
  let closeAfterResponse = false;
  const afterResponseTasks: Array<() => Promise<void> | void> = [];
  const runAfterResponseTasks = async (): Promise<void> => {
    if (closeAfterResponse || afterResponseTasks.length)
      await connState.outbound?.waitForControl();
    for (const task of afterResponseTasks) {
      try {
        await task();
      } catch (error) {
        console.error("[WS Relay] After-response task failed:", error);
      }
    }
    if (closeAfterResponse) {
      ws.close(4004, "Security client revoked");
    }
  };

  try {
    const url = new URL(request.path, baseUrl);
    const requestHeaders = new Headers(request.headers);
    requestHeaders.delete("Accept-Encoding");
    requestHeaders.set("X-Yep-Anywhere", "true");
    requestHeaders.set("X-Ws-Relay", "true");
    if (connState.clientVersion) {
      requestHeaders.set("X-Yep-Client-Version", connState.clientVersion);
    }
    if (request.body !== undefined) {
      requestHeaders.set("Content-Type", "application/json");
    }

    const fetchInit: RequestInit = {
      method: request.method,
      headers: requestHeaders,
      signal,
    };

    if (
      request.body !== undefined &&
      request.method !== "GET" &&
      request.method !== "DELETE"
    ) {
      fetchInit.body = JSON.stringify(request.body);
    }

    const fetchRequest = new Request(url.toString(), fetchInit);
    // Mark requests from authenticated websocket transport as internal auth so
    // cookie middleware does not re-challenge routed API requests.
    const ownerSessionId = connState.sessionId;
    const srpTransport =
      hasEstablishedSrpTransport(connState) &&
      connState.username &&
      connState.sessionId &&
      connState.transportNonce &&
      connState.authenticationMethod
        ? {
            kind: "srp" as const,
            username: connState.username,
            sessionId: connState.sessionId,
            transportNonce: connState.transportNonce,
            authenticationMethod: connState.authenticationMethod,
            transport: connState.transport,
            connectionId: connState.connectionId,
            isActive: () =>
              !connState.cleanupStarted &&
              hasEstablishedSrpTransport(connState) &&
              connState.sessionId === ownerSessionId &&
              typeof ownerSessionId === "string" &&
              remoteSessionService?.getResumeSessionFailure(ownerSessionId) ===
                null &&
              ws.isOpen?.() === true,
            ...(connState.peerAddress
              ? { peerAddress: connState.peerAddress }
              : {}),
            closeConnection: () => ws.close(4004, "Security client revoked"),
            closeAfterResponse: () => {
              closeAfterResponse = true;
            },
            deferAfterResponse: (task: () => Promise<void> | void) => {
              afterResponseTasks.push(task);
            },
          }
        : null;
    const response = await responsePolicy.dispatchRelay(
      request,
      fetchRequest,
      srpTransport,
      app,
      connState,
      responseFrameMode.kind === "srp_encrypted" && !!send.sendResponseChunk,
    );
    if (signal?.aborted) {
      void response.body?.cancel().catch(() => undefined);
      return;
    }

    let responseStatus = response.status;
    let body: unknown;
    let validatedJsonBody: { bytes: Uint8Array; text: string } | undefined;
    const contentType = response.headers.get("Content-Type") ?? "";
    const jsonResponse = isJsonMediaType(contentType);
    const downloadResponse =
      response.ok &&
      (url.searchParams.get("download") === "true" ||
        response.headers
          .get("Content-Disposition")
          ?.split(";", 1)[0]
          ?.trim()
          .toLowerCase() === "attachment");
    const binaryResponse =
      !(legacyPublicShareRequest && !jsonResponse) &&
      (downloadResponse ||
        (!jsonResponse && isRelayBinaryMediaType(contentType)));
    const streamedBody = responsePolicy.relayStreamBody(
      request,
      response,
      responseFrameMode.kind === "srp_encrypted" &&
        !isPreauthPublicShareRequest,
      binaryResponse,
    );
    if (streamedBody && send.sendResponseChunk) {
      const headers = relayedResponseHeaders(response);
      await streamRelayResponse(
        request.id,
        response,
        streamedBody,
        Object.keys(headers).length > 0 ? headers : undefined,
        send,
        send.sendResponseChunk,
        connState,
        responseFrameMode,
        request.stream === "connection",
        ws,
      );
      return;
    }
    const maxBytes = isPreauthPublicShareRequest
      ? LEGACY_PUBLIC_SHARE_RELAY_MAX_BYTES
      : binaryResponse
        ? RELAY_BINARY_RESPONSE_MAX_BYTES
        : undefined;
    const declaredOverflow =
      maxBytes !== undefined &&
      declaredResponseExceedsLimit(response, maxBytes);
    if (declaredOverflow) {
      await cancelOversizedResponseBody(response);
    }
    const responseBody = declaredOverflow
      ? {
          bytes: new Uint8Array(),
          overflow: true,
          observedBytes: Number(response.headers.get("Content-Length")),
        }
      : await readResponseBody(response, {
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(isPreauthPublicShareRequest && legacyPublicShareRequest
            ? {
                maxProducerChunkBytes:
                  LEGACY_PUBLIC_SHARE_RESPONSE_CHUNK_MAX_BYTES,
              }
            : {}),
          signal,
        });

    if (signal?.aborted) return;
    if (responseBody.overflow) {
      responseStatus = 413;
      const kind = !isPreauthPublicShareRequest
        ? "file"
        : legacyPublicShareRequest
          ? "legacy-session"
          : "public-resource";
      body =
        kind === "file"
          ? { error: RELAY_RESPONSE_TOO_LARGE_ERROR, retryable: false }
          : kind === "legacy-session"
            ? {
                error:
                  "This public share is too large for the legacy relay response; update the public viewer and YA server",
                retryable: false,
                updateRequired: true,
              }
            : {
                error:
                  "This public share resource is too large for relay access; use a direct connection or request a smaller file",
                retryable: false,
              };
      getLogger().warn(
        `[WS Relay] ${kind === "file" ? "File" : "Public share"} response capped: method=${request.method}, kind=${kind}, status=${response.status}, bytes=${responseBody.observedBytes}`,
      );
    } else if (legacyPublicShareRequest && !jsonResponse) {
      const text = new TextDecoder().decode(responseBody.bytes);
      body = text || null;
    } else if (downloadResponse) {
      // Downloads preserve original bytes, including JSON formatting and
      // integers that parsing would round. Keep errors on their normal path.
      body = {
        _binary: true,
        data: Buffer.from(responseBody.bytes).toString("base64"),
      };
    } else if (jsonResponse) {
      relayResponseSerializationStats.eligibleJsonResponses += 1;
      const parsed = parseRelayJsonBody(responseBody.bytes);
      if (!parsed.valid) {
        relayResponseSerializationStats.fallbackResponses += 1;
        relayResponseSerializationStats.invalidJsonFallbacks += 1;
        body = null;
      } else if (send.sendValidatedJsonResponse) {
        validatedJsonBody = {
          bytes: responseBody.bytes,
          text: parsed.text,
        };
      } else {
        relayResponseSerializationStats.fallbackResponses += 1;
        relayResponseSerializationStats.unsupportedSenderFallbacks += 1;
        body = parsed.value;
      }
    } else if (isRelayBinaryMediaType(contentType)) {
      body = {
        _binary: true,
        data: Buffer.from(responseBody.bytes).toString("base64"),
      };
    } else {
      const text = new TextDecoder().decode(responseBody.bytes);
      body = text || null;
    }

    const responseHeaders = relayedResponseHeaders(response);
    if (responseBody.overflow) {
      responseHeaders["content-type"] = "application/json; charset=UTF-8";
    }

    const relayHeaders =
      Object.keys(responseHeaders).length > 0 ? responseHeaders : undefined;
    if (validatedJsonBody && send.sendValidatedJsonResponse) {
      relayResponseSerializationStats.rawFastPathHits += 1;
      relayResponseSerializationStats.rawBodyBytes +=
        validatedJsonBody.bytes.byteLength;
      send.sendValidatedJsonResponse(
        {
          type: "response",
          id: request.id,
          status: responseStatus,
          headers: relayHeaders,
          bodyBytes: validatedJsonBody.bytes,
          bodyText: validatedJsonBody.text,
        },
        responseFrameMode,
      );
    } else {
      send(
        {
          type: "response",
          id: request.id,
          status: responseStatus,
          headers: relayHeaders,
          body,
        },
        responseFrameMode,
      );
    }
  } catch (err) {
    if (signal?.aborted) return;
    if (publicShareRequest) {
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
    if (trackedRequest) finishRelayRequest(connState, request.id);
    if (
      preauthController &&
      connState.preauthPublicShareRequest?.controller === preauthController
    ) {
      connState.preauthPublicShareRequest = null;
    }
    await runAfterResponseTasks();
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
  const limitedUser = limitedIdentityForConnection(
    connState,
    remoteAccessService?.getUsername() ?? null,
  );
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
    await handleSrpResumeInit(ws, connState, parsed, remoteSessionService);
    return;
  }

  if (isSrpSessionResume(parsed)) {
    await handleSrpResume(ws, connState, parsed, remoteSessionService);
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
