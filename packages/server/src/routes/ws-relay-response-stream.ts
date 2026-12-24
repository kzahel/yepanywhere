import {
  RELAY_RESPONSE_STREAM_CHUNK_BYTES,
  RELAY_RESPONSE_STREAM_IDLE_TIMEOUT_MS,
  RELAY_RESPONSE_STREAM_WINDOW_BYTES,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import {
  cancelResponseStream,
  cleanupConnectionState,
} from "./ws-relay-connection-lifecycle.js";
import type {
  ConnectionState,
  RelayResponseStreamState,
  RequestResponseFrameMode,
  SendFn,
  WSAdapter,
} from "./ws-relay-connection-state.js";
import * as responsePolicy from "./ws-stream-policy.js";

/** Records a client's acknowledgement of streamed body bytes. */
export function handleResponseStreamAck(
  connState: ConnectionState,
  id: string,
  bytes: unknown,
): void {
  const stream = connState.responseStreams.get(id);
  if (!stream || !Number.isSafeInteger(bytes)) return;
  if (
    typeof bytes !== "number" ||
    bytes <= stream.ackedBytes ||
    bytes > stream.sentBytes
  )
    return;
  if (stream.connectionWindow)
    connState.responseStreamBytes -= bytes - stream.ackedBytes;
  stream.ackedBytes = bytes;
  if (stream.connectionWindow) {
    if (stream.ended) {
      if (stream.receiptTimer) clearTimeout(stream.receiptTimer);
      if (bytes === stream.sentBytes) connState.responseStreams.delete(id);
      else armResponseReceiptDeadline(stream);
    }
    wakeNativeResponseStreams(connState);
    stream.wake?.();
  } else {
    stream.wake?.();
  }
}

/** Stops a streamed body the client no longer wants. */
export function handleResponseStreamCancel(
  connState: ConnectionState,
  id: string,
): void {
  const stream = connState.responseStreams.get(id);
  if (!stream) return;
  cancelResponseStream(stream);
  if (stream.connectionWindow) wakeNativeResponseStreams(connState);
  else connState.outbound?.dropChunks(id);
}

class ResponseStreamStalledError extends Error {
  constructor() {
    super("The client stopped reading the streamed response");
    this.name = "ResponseStreamStalledError";
  }
}

function armResponseReceiptDeadline(stream: RelayResponseStreamState): void {
  // Let native's own idle discard/ACK finish before closing an abandoned source.
  stream.receiptTimer = setTimeout(
    stream.receiptExpired,
    RELAY_RESPONSE_STREAM_IDLE_TIMEOUT_MS + 15_000,
  );
}

function wakeNativeResponseStreams(connState: ConnectionState): void {
  connState.responseStreamWaiters[0]?.wake?.();
  for (const stream of connState.responseStreamBorrowers) stream.wake?.();
}

// The native source admits eight readers. Reserve one 64 KiB bridge-sized
// piece for every other current or future slot; lend the rest to active reads.
// Retained tails also cover their slot's floor until receipt transfers that
// reservation back to the future-slot pool; ending must not lend it away.
function nativeResponseReservation(
  connState: ConnectionState,
  current: RelayResponseStreamState,
): number {
  let count = 0;
  let reserved = 0;
  const floor = RELAY_RESPONSE_STREAM_CHUNK_BYTES / 2;
  for (const stream of connState.responseStreams.values()) {
    if (!stream.connectionWindow) continue;
    count++;
    if (stream !== current)
      reserved += Math.max(0, floor - (stream.sentBytes - stream.ackedBytes));
  }
  return reserved + Math.max(0, 8 - count) * floor;
}

/**
 * Waits until `sentBytes` fits the client's window. Returns false when the
 * stream was cancelled; throws when the client makes no progress in time.
 */
async function waitForResponseStreamWindow(
  connState: ConnectionState,
  stream: RelayResponseStreamState,
  bytes: number,
): Promise<boolean> {
  const idleBudget =
    RELAY_RESPONSE_STREAM_IDLE_TIMEOUT_MS +
    (stream.connectionWindow ? 15_000 : 0);
  let deadline = Date.now() + idleBudget;
  const waiters = connState.responseStreamWaiters;
  const removeWaiter = () => {
    const index = waiters.indexOf(stream);
    if (index >= 0) waiters.splice(index, 1);
    waiters[0]?.wake?.();
  };
  try {
    while (!stream.cancelled) {
      const blocked =
        (stream.connectionWindow
          ? connState.responseStreamBytes
          : stream.sentBytes - stream.ackedBytes) +
          bytes >
        RELAY_RESPONSE_STREAM_WINDOW_BYTES;
      const bodyBlocked =
        stream.connectionWindow &&
        connState.responseStreamBytes +
          bytes +
          nativeResponseReservation(connState, stream) >
          RELAY_RESPONSE_STREAM_WINDOW_BYTES;
      const behindPeer =
        stream.connectionWindow && waiters.length > 0 && waiters[0] !== stream;
      if (!blocked && !bodyBlocked && !behindPeer) {
        stream.sentBytes += bytes;
        if (stream.connectionWindow) connState.responseStreamBytes += bytes;
        return true;
      }
      // A reader withholding its own credit cannot sit at the connection FIFO
      // head and block peers that still have per-body capacity.
      if (bodyBlocked && waiters.includes(stream)) removeWaiter();
      if (bodyBlocked) connState.responseStreamBorrowers.add(stream);
      else connState.responseStreamBorrowers.delete(stream);
      if (stream.connectionWindow && !bodyBlocked && !waiters.includes(stream))
        waiters.push(stream);
      const acked = stream.ackedBytes;
      const timedOut = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(
          () => resolve(true),
          Math.max(0, deadline - Date.now()),
        );
        stream.wake = () => {
          clearTimeout(timer);
          resolve(false);
        };
      });
      stream.wake = null;
      if (stream.ackedBytes > acked) deadline = Date.now() + idleBudget;
      if (!stream.cancelled && timedOut) {
        throw new ResponseStreamStalledError();
      }
    }
    return false;
  } finally {
    if (stream.connectionWindow) {
      connState.responseStreamBorrowers.delete(stream);
      removeWaiter();
    }
  }
}

/**
 * Sends a successful body as a stream: a start message, raw chunks no further
 * ahead of the client's acknowledgements than the send window, and an end
 * message. Nothing beyond one read is buffered, and the body has no size
 * limit. Never throws: a failure after the start is reported in the end
 * message, since the client has already accepted the status.
 */
export async function streamRelayResponse(
  id: string,
  response: Response,
  body: ReadableStream<Uint8Array>,
  headers: Record<string, string> | undefined,
  send: SendFn,
  sendChunk: (requestId: string, bytes: Uint8Array) => boolean,
  connState: ConnectionState,
  frameMode: RequestResponseFrameMode,
  connectionWindow: boolean,
  ws: WSAdapter,
): Promise<void> {
  const declaredLength = response.headers.get("Content-Length");
  if (responsePolicy.dropClosedBody(connState, body)) return;
  const reader = body.getReader();
  if (
    connState.responseStreams.has(id) ||
    (connectionWindow && connState.responseStreams.size >= 128)
  ) {
    await reader.cancel();
    reader.releaseLock();
    send(
      {
        type: "response",
        id,
        status: 503,
        body: {
          error: connState.responseStreams.has(id)
            ? "Duplicate response stream ID"
            : "Too many retained response streams",
        },
      },
      frameMode,
    );
    return;
  }
  const stream: RelayResponseStreamState = {
    ackedBytes: 0,
    sentBytes: 0,
    connectionWindow,
    ended: false,
    receiptTimer: null,
    receiptExpired: () => {
      cleanupConnectionState(connState);
      ws.close(1008, "Response receipt deadline exceeded");
    },
    cancelled: false,
    wake: null,
    cancelRead: () => reader.cancel(),
  };
  connState.responseStreams.set(id, stream);
  send(
    {
      type: "response_stream_start",
      id,
      status: response.status,
      headers,
      ...(declaredLength && /^\d+$/.test(declaredLength)
        ? { length: Number(declaredLength) }
        : {}),
    },
    frameMode,
  );

  let sentBytes = 0;
  const chunkBytes = connectionWindow
    ? RELAY_RESPONSE_STREAM_CHUNK_BYTES / 2
    : RELAY_RESPONSE_STREAM_CHUNK_BYTES;
  let completed = false;
  let error: string | undefined;
  try {
    reading: while (!stream.cancelled) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      for (let offset = 0; offset < value.byteLength; offset += chunkBytes) {
        const piece = value.subarray(offset, offset + chunkBytes);
        if (
          !(await waitForResponseStreamWindow(
            connState,
            stream,
            piece.byteLength,
          )) ||
          (stream.cancelled && !connectionWindow)
        ) {
          break reading;
        }
        if (!sendChunk(id, piece)) {
          stream.cancelled = true;
          break reading;
        }
        sentBytes += piece.byteLength;
      }
    }
  } catch (err) {
    error =
      err instanceof ResponseStreamStalledError
        ? err.message
        : "The file could not be read completely";
    if (!stream.cancelled)
      getLogger().warn(
        `[WS Relay] Streamed response stopped: bytes=${sentBytes}, reason=${err instanceof Error ? err.message : String(err)}`,
      );
  } finally {
    stream.ended = true;
    if (connectionWindow) {
      wakeNativeResponseStreams(connState);
      if (stream.ackedBytes === stream.sentBytes || connState.cleanupStarted) {
        connState.responseStreams.delete(id);
      } else {
        armResponseReceiptDeadline(stream);
      }
    }
    if (!completed) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }

  if (!stream.cancelled || connectionWindow)
    await connState.outbound?.waitForChunks(id);
  if (!connectionWindow) connState.responseStreams.delete(id);
  if (!connState.cleanupStarted && (!stream.cancelled || connectionWindow)) {
    send(
      { type: "response_stream_end", id, ...(error ? { error } : {}) },
      frameMode,
    );
  }
}
