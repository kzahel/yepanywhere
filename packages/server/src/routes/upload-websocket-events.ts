import type {
  UploadClientMessage,
  UploadCompleteMessage,
  UploadErrorMessage,
  UploadProgressMessage,
  UploadServerMessage,
} from "@yep-anywhere/shared";
import type { WSContext, WSEvents, WSMessageReceive } from "hono/ws";

const PROGRESS_INTERVAL_BYTES = 64 * 1024;

type UploadStart = UploadClientMessage & { type: "start" };

/** Where one upload socket's bytes go. */
export interface UploadWebSocketBackend {
  startUpload(msg: UploadStart): Promise<{ uploadId: string }>;
  writeChunk(uploadId: string, chunk: Buffer): Promise<number>;
  completeUpload(uploadId: string): Promise<UploadCompleteMessage>;
  cancelUpload(uploadId: string): Promise<void>;
}

function uploadErrorCode(error: unknown, fallback: string): string {
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOSPC") {
    return "DISK_FULL";
  }
  return fallback;
}

function sendMessage(ws: WSContext, msg: UploadServerMessage): void {
  ws.send(JSON.stringify(msg));
}

function sendError(ws: WSContext, message: string, code?: string): void {
  const errorMsg: UploadErrorMessage = { type: "error", message, code };
  sendMessage(ws, errorMsg);
}

/** Report a failed backend call by its own message and code where it has one. */
function sendFailure(
  ws: WSContext,
  err: unknown,
  fallbackMessage: string,
  fallbackCode: string,
): void {
  const message = err instanceof Error ? err.message : fallbackMessage;
  sendError(ws, message, uploadErrorCode(err, fallbackCode));
}

/** One frame's bytes, or null when it carries none this server can read. */
function frameBytes(
  data: Exclude<WSMessageReceive, Blob> | Buffer,
): Buffer | null {
  if (typeof data === "string") return Buffer.from(data);
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer || data instanceof SharedArrayBuffer) {
    return Buffer.from(data as ArrayBuffer);
  }
  return null;
}

/**
 * The control message a frame carries, or null for file bytes. Clients may
 * send control messages as text or binary frames, so any frame that reads as
 * a JSON object is one.
 */
function controlMessage(text: string | undefined): UploadClientMessage | null {
  const trimmed = text?.trim();
  if (!trimmed?.startsWith("{")) return null;
  try {
    return JSON.parse(trimmed) as UploadClientMessage;
  } catch {
    // Not valid JSON - treat as binary data
    return null;
  }
}

/** The events of one upload connection, which carries one upload at a time. */
export function createUploadWebSocketEvents(
  validate: () => Promise<boolean>,
  validationFailedMessage: string,
  backend: UploadWebSocketBackend,
): WSEvents {
  // Track current upload for this connection
  let currentUploadId: string | null = null;
  let lastProgressSent = 0;

  // Validation promise - we need to await this before processing messages
  // because onOpen can be async but Hono's Node adapter doesn't wait for it
  let validationPromise: Promise<boolean> | null = null;
  let validationResult: boolean | null = null;

  // Message queue to serialize async message handling
  // This prevents race conditions where binary chunks arrive before
  // the async startUpload() completes
  let messageQueue: Promise<void> = Promise.resolve();

  const startUpload = async (msg: UploadStart, ws: WSContext) => {
    if (currentUploadId) {
      await backend.cancelUpload(currentUploadId);
    }

    try {
      const { uploadId } = await backend.startUpload(msg);
      currentUploadId = uploadId;
      lastProgressSent = 0;
    } catch (err) {
      sendFailure(ws, err, "Failed to start upload", "START_ERROR");
    }
  };

  const endUpload = async (ws: WSContext) => {
    if (!currentUploadId) {
      sendError(ws, "No upload in progress", "NO_UPLOAD");
      return;
    }

    const uploadId = currentUploadId;
    try {
      const complete = await backend.completeUpload(uploadId);
      sendMessage(ws, complete);
      currentUploadId = null;
    } catch (err) {
      sendFailure(ws, err, "Failed to complete upload", "COMPLETE_ERROR");
      await backend.cancelUpload(uploadId);
      currentUploadId = null;
    }
  };

  const cancelUpload = async () => {
    if (currentUploadId) {
      await backend.cancelUpload(currentUploadId);
      currentUploadId = null;
    }
  };

  const writeChunk = async (chunk: Buffer | null, ws: WSContext) => {
    if (!currentUploadId) {
      sendError(
        ws,
        "No upload started - send start message first",
        "NO_UPLOAD",
      );
      return;
    }

    const uploadId = currentUploadId;
    try {
      if (!chunk) {
        sendError(ws, "Invalid chunk data", "INVALID_CHUNK");
        return;
      }

      const bytesReceived = await backend.writeChunk(uploadId, chunk);

      if (bytesReceived - lastProgressSent >= PROGRESS_INTERVAL_BYTES) {
        const progress: UploadProgressMessage = {
          type: "progress",
          bytesReceived,
        };
        sendMessage(ws, progress);
        lastProgressSent = bytesReceived;
      }
    } catch (err) {
      sendFailure(ws, err, "Write failed", "WRITE_ERROR");
      await backend.cancelUpload(uploadId);
      currentUploadId = null;
    }
  };

  // Process a single message - must be called sequentially via the queue
  const processMessage = async (
    data: WSMessageReceive | Buffer,
    ws: WSContext,
  ): Promise<void> => {
    if (validationResult === null && validationPromise !== null) {
      validationResult = await validationPromise;
    }

    if (!validationResult) {
      sendError(ws, "Connection not validated", "NOT_VALIDATED");
      return;
    }

    const chunk = frameBytes(
      data instanceof Blob ? await data.arrayBuffer() : data,
    );
    const msg = controlMessage(
      typeof data === "string" ? data : chunk?.toString("utf8"),
    );
    // Otherwise, treat as binary chunk data
    if (msg === null) return writeChunk(chunk, ws);

    switch (msg.type) {
      case "start":
        return startUpload(msg, ws);
      case "end":
        return endUpload(ws);
      case "cancel":
        return cancelUpload();
    }
  };

  return {
    onOpen(_evt, ws) {
      // Messages await this too, so a failure must settle as "not valid".
      validationPromise = validate().catch((err) => {
        console.error("[Upload WS] Validation error:", err);
        return false;
      });
      void validationPromise.then((result) => {
        validationResult = result;
        if (!result) {
          sendError(ws, validationFailedMessage, "VALIDATION_FAILED");
          ws.close(1008, "Validation failed");
        }
      });
    },

    onMessage(evt, ws) {
      messageQueue = messageQueue.then(() =>
        processMessage(evt.data, ws).catch((err) => {
          console.error("[Upload WS] Unexpected error:", err);
          sendError(ws, "Internal error", "INTERNAL_ERROR");
        }),
      );
    },

    async onClose(_evt, _ws) {
      // Drain admitted writes before cancelling the upload to avoid racing a write.
      await messageQueue;
      if (currentUploadId) {
        await backend.cancelUpload(currentUploadId);
      }
    },

    onError(_evt, _ws) {
      if (currentUploadId) {
        backend.cancelUpload(currentUploadId).catch(() => {});
      }
    },
  };
}
