import type {
  BinaryFormatValue,
  ClientCapabilities,
  RemoteClientMessage,
  RelayRequestCancel,
} from "@yep-anywhere/shared";
import {
  BinaryEnvelopeError,
  BinaryFormat,
  BinaryFrameError,
  isBinaryData,
  isClientCapabilities,
} from "@yep-anywhere/shared";
import { decompressGzip, decryptBinaryEnvelopeRaw } from "../crypto/index.js";
import { getLogger } from "../logging/logger.js";
import type { UploadManager } from "../uploads/manager.js";
import type { AttachmentStagingService } from "../uploads/AttachmentStagingService.js";
import type {
  ConnectionState,
  SendFn,
  WSAdapter,
} from "./ws-relay-connection-state.js";
import type { RelayUploadState } from "./ws-relay-uploads.js";
import type { SpeechWebSocketSession } from "./speech.js";
import { isRelayRequestCancelId } from "./ws-relay-request-cancel.js";
import { hasEstablishedSrpTransport } from "./ws-transport-auth.js";
import {
  isBinaryEncryptedEnvelope,
  rejectPlaintextBinaryWhenEncryptedRequired,
  unwrapSequencedClientMessage,
} from "./ws-transport-message-auth.js";

/**
 * Options for handleMessage that differ between direct and relay connections.
 */
export interface HandleMessageOptions {
  /**
   * Whether the message was received as a binary frame.
   * If provided, this takes precedence over isBinaryData() check.
   * Required for raw ws connections where all data arrives as Buffers.
   */
  isBinary?: boolean;
  /** Per-connection relayed speech session holder. */
  speechSessionRef?: { current: SpeechWebSocketSession | null };
}

interface DecodeFrameDeps {
  uploads: Map<string, RelayUploadState>;
  send: SendFn;
  uploadManager: UploadManager;
  attachmentStagingService?: AttachmentStagingService;
  routeClientMessage: (msg: RemoteClientMessage) => Promise<void>;
  handleSpeechAudio?: (payload: Uint8Array) => Promise<void> | void;
  handleBinaryUploadChunk: (
    uploads: Map<string, RelayUploadState>,
    payload: Uint8Array,
    send: SendFn,
    uploadManager: UploadManager,
    attachmentStagingService?: AttachmentStagingService,
  ) => Promise<void>;
}

/** Hand a decrypted JSON payload to the client-message router. */
async function routeDecryptedJson(
  ws: WSAdapter,
  connState: ConnectionState,
  format: BinaryFormatValue,
  payload: Uint8Array,
  routeClientMessage: DecodeFrameDeps["routeClientMessage"],
): Promise<void> {
  try {
    let jsonStr: string;
    if (format === BinaryFormat.COMPRESSED_JSON) {
      jsonStr = decompressGzip(payload);
    } else {
      jsonStr = new TextDecoder().decode(payload);
    }
    const parsed = JSON.parse(jsonStr);
    const msg = unwrapSequencedClientMessage(ws, connState, parsed);
    if (!msg) {
      return;
    }

    await routeClientMessage(msg);
  } catch {
    console.warn("[WS Relay] Failed to parse decrypted binary envelope");
    ws.close(4004, "Decryption failed");
  }
}

/** Decrypt an established session's envelope and dispatch what it carries. */
async function handleEncryptedBinaryFrame(
  ws: WSAdapter,
  bytes: Uint8Array,
  connState: ConnectionState,
  {
    uploads,
    send,
    uploadManager,
    attachmentStagingService,
    routeClientMessage,
    handleSpeechAudio,
    handleBinaryUploadChunk,
  }: DecodeFrameDeps,
): Promise<void> {
  try {
    const result = connState.sessionKey
      ? decryptBinaryEnvelopeRaw(bytes, connState.sessionKey)
      : null;
    if (!result) {
      getLogger().warn("[WS Relay] Failed to decrypt binary envelope");
      ws.close(4004, "Decryption failed");
      return;
    }

    const { format, payload } = result;

    if (format === BinaryFormat.BINARY_UPLOAD) {
      await handleBinaryUploadChunk(
        uploads,
        payload,
        send,
        uploadManager,
        attachmentStagingService,
      );
      return;
    }

    if (format === BinaryFormat.SPEECH_AUDIO) {
      if (handleSpeechAudio) {
        await handleSpeechAudio(payload);
      } else {
        send({
          type: "speech_event",
          message: {
            type: "error",
            message: "Speech relay is unavailable",
          },
        });
      }
      return;
    }

    if (
      format !== BinaryFormat.JSON &&
      format !== BinaryFormat.COMPRESSED_JSON
    ) {
      const formatByte = format as number;
      console.warn(
        `[WS Relay] Unsupported encrypted format: 0x${formatByte.toString(16).padStart(2, "0")}`,
      );
      send({
        type: "response",
        id: "binary-format-error",
        status: 400,
        body: {
          error: `Unsupported binary format: 0x${formatByte.toString(16).padStart(2, "0")}`,
        },
      });
      return;
    }

    await routeDecryptedJson(
      ws,
      connState,
      format,
      payload,
      routeClientMessage,
    );
  } catch (err) {
    if (err instanceof BinaryEnvelopeError) {
      console.warn(
        `[WS Relay] Binary envelope error (${err.code}):`,
        err.message,
      );
      if (err.code === "UNKNOWN_VERSION") {
        ws.close(4002, err.message);
      }
    } else {
      console.warn("[WS Relay] Failed to process binary envelope:", err);
    }
  }
}

/** Decode an unencrypted binary frame; null when it was handled or refused. */
async function decodePlaintextBinaryFrame(
  ws: WSAdapter,
  bytes: Uint8Array,
  connState: ConnectionState,
  {
    uploads,
    send,
    uploadManager,
    attachmentStagingService,
    handleBinaryUploadChunk,
  }: DecodeFrameDeps,
): Promise<unknown | null> {
  try {
    const format = bytes[0] as number;
    if (
      format !== BinaryFormat.JSON &&
      format !== BinaryFormat.BINARY_UPLOAD &&
      format !== BinaryFormat.COMPRESSED_JSON &&
      format !== BinaryFormat.SPEECH_AUDIO
    ) {
      throw new BinaryFrameError(
        `Unknown format byte: 0x${format.toString(16).padStart(2, "0")}`,
        "UNKNOWN_FORMAT",
      );
    }
    const payload = bytes.slice(1);
    connState.useBinaryFrames = true;

    if (format === BinaryFormat.BINARY_UPLOAD) {
      await handleBinaryUploadChunk(
        uploads,
        payload,
        send,
        uploadManager,
        attachmentStagingService,
      );
      return null;
    }

    if (format === BinaryFormat.SPEECH_AUDIO) {
      send({
        type: "speech_event",
        message: {
          type: "error",
          message: "Speech relay requires encrypted transport",
        },
      });
      return null;
    }

    if (format !== BinaryFormat.JSON) {
      console.warn(
        `[WS Relay] Unsupported binary format: 0x${format.toString(16).padStart(2, "0")}`,
      );
      send({
        type: "response",
        id: "binary-format-error",
        status: 400,
        body: {
          error: `Unsupported binary format: 0x${format.toString(16).padStart(2, "0")}`,
        },
      });
      return null;
    }

    const decoder = new TextDecoder("utf-8", { fatal: true });
    const json = decoder.decode(payload);
    return JSON.parse(json);
  } catch (err) {
    if (err instanceof BinaryFrameError) {
      getLogger().warn(
        { code: err.code, error: err.message },
        "[WS Relay] Binary frame error",
      );
      if (err.code === "UNKNOWN_FORMAT") {
        ws.close(4002, err.message);
      }
    } else {
      console.warn("[WS Relay] Failed to decode binary frame:", err);
    }
    return null;
  }
}

/**
 * Decode a WS frame into parsed JSON when it needs SRP/auth processing.
 * Returns null when the frame was fully handled.
 */
export async function decodeFrameToParsedMessage(
  ws: WSAdapter,
  data: unknown,
  options: HandleMessageOptions,
  connState: ConnectionState,
  srpRequiredPolicy: boolean,
  deps: DecodeFrameDeps,
): Promise<unknown | null> {
  const isFrameBinary = options.isBinary ?? isBinaryData(data);

  if (isFrameBinary) {
    let bytes: Uint8Array;
    if (data instanceof ArrayBuffer) {
      bytes = new Uint8Array(data);
    } else if (data instanceof Uint8Array || Buffer.isBuffer(data)) {
      bytes = data;
    } else {
      console.warn("[WS Relay] Binary frame has unexpected data type");
      return null;
    }

    if (bytes.length === 0) {
      console.warn("[WS Relay] Empty binary frame");
      return null;
    }

    if (
      hasEstablishedSrpTransport(connState) &&
      isBinaryEncryptedEnvelope(bytes, connState)
    ) {
      await handleEncryptedBinaryFrame(ws, bytes, connState, deps);
      return null;
    }

    if (
      rejectPlaintextBinaryWhenEncryptedRequired(
        ws,
        connState,
        srpRequiredPolicy,
      )
    ) {
      return null;
    }

    return decodePlaintextBinaryFrame(ws, bytes, connState, deps);
  }

  let textData: string;
  if (typeof data === "string") {
    textData = data;
  } else if (data instanceof Uint8Array || Buffer.isBuffer(data)) {
    textData = Buffer.from(data).toString("utf-8");
  } else {
    console.warn("[WS Relay] Ignoring unknown message type");
    return null;
  }

  try {
    return JSON.parse(textData);
  } catch {
    getLogger().warn(
      `[WS Relay] Failed to parse text frame: characters=${textData.length}`,
    );
    return null;
  }
}

interface MessageRouteHandlers {
  onClientCapabilities: (msg: ClientCapabilities) => Promise<void> | void;
  onRequest: (msg: RemoteClientMessage & { type: "request" }) => Promise<void>;
  onSubscribe: (
    msg: RemoteClientMessage & { type: "subscribe" },
  ) => Promise<void> | void;
  onUnsubscribe: (
    msg: RemoteClientMessage & { type: "unsubscribe" },
  ) => Promise<void> | void;
  onUploadStart: (
    msg: RemoteClientMessage & { type: "upload_start" },
  ) => Promise<void>;
  onStagedUploadStart: (
    msg: RemoteClientMessage & { type: "staged_upload_start" },
  ) => Promise<void>;
  onUploadChunk: (
    msg: RemoteClientMessage & { type: "upload_chunk" },
  ) => Promise<void>;
  onUploadEnd: (
    msg: RemoteClientMessage & { type: "upload_end" },
  ) => Promise<void>;
  onPing: (msg: RemoteClientMessage & { type: "ping" }) => Promise<void> | void;
  onRequestCancel?: (msg: RelayRequestCancel) => void;
  onResponseStreamAck?: (
    msg: RemoteClientMessage & { type: "response_stream_ack" },
  ) => void;
  onResponseStreamCancel?: (
    msg: RemoteClientMessage & { type: "response_stream_cancel" },
  ) => void;
  onSpeechControl?: (
    msg: RemoteClientMessage & { type: "speech_control" },
  ) => Promise<void> | void;
  onDeviceMessage?: (msg: RemoteClientMessage) => Promise<void> | void;
}

function getMessageId(msg: RemoteClientMessage): string | undefined {
  switch (msg.type) {
    case "request":
      return msg.id;
    case "subscribe":
      return msg.subscriptionId;
    case "upload_start":
    case "staged_upload_start":
    case "upload_chunk":
    case "upload_end":
      return msg.uploadId;
    case "device_stream_start":
    case "device_stream_stop":
    case "device_webrtc_answer":
    case "device_ice_candidate":
    case "speech_control":
      return (msg as { sessionId?: string }).sessionId;
    default:
      return undefined;
  }
}

/**
 * Route a parsed client message and normalize error responses.
 */
export async function routeClientMessageSafely(
  msg: RemoteClientMessage,
  send: SendFn,
  handlers: MessageRouteHandlers,
): Promise<void> {
  try {
    switch (msg.type) {
      case "client_capabilities":
        if (!isClientCapabilities(msg)) {
          console.warn("[WS Relay] Invalid client capabilities message");
          break;
        }
        await handlers.onClientCapabilities(msg);
        break;
      case "request":
        await handlers.onRequest(msg);
        break;
      case "subscribe":
        await handlers.onSubscribe(msg);
        break;
      case "unsubscribe":
        await handlers.onUnsubscribe(msg);
        break;
      case "upload_start":
        await handlers.onUploadStart(msg);
        break;
      case "staged_upload_start":
        await handlers.onStagedUploadStart(msg);
        break;
      case "upload_chunk":
        await handlers.onUploadChunk(msg);
        break;
      case "upload_end":
        await handlers.onUploadEnd(msg);
        break;
      case "ping":
        await handlers.onPing(msg);
        break;
      case "request_cancel":
        if (isRelayRequestCancelId(msg.id)) handlers.onRequestCancel?.(msg);
        break;
      case "response_stream_ack":
        handlers.onResponseStreamAck?.(msg);
        break;
      case "response_stream_cancel":
        handlers.onResponseStreamCancel?.(msg);
        break;
      case "speech_control":
        if (handlers.onSpeechControl) {
          await handlers.onSpeechControl(msg);
        } else {
          console.warn("[WS Relay] Speech control received but no handler");
        }
        break;
      case "device_stream_start":
      case "device_stream_stop":
      case "device_webrtc_answer":
      case "device_ice_candidate":
        if (handlers.onDeviceMessage) {
          await handlers.onDeviceMessage(msg);
        } else {
          console.warn("[WS Relay] Device message received but no handler");
        }
        break;
      default:
        console.warn(
          "[WS Relay] Unknown message type:",
          (msg as { type?: string }).type,
        );
    }
  } catch (err) {
    const messageId = getMessageId(msg);
    getLogger().error(
      { err, type: msg.type, messageId },
      "[WS Relay] Unhandled error in routeMessage",
    );
    if (messageId) {
      try {
        send({
          type: "response",
          id: messageId,
          status: 500,
          body: { error: "Internal server error" },
        });
      } catch (sendErr) {
        console.warn("[WS Relay] Failed to send error response:", sendErr);
      }
    }
  }
}
