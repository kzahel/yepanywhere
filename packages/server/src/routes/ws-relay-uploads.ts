import type {
  RelayStagedUploadStart,
  RelayUploadChunk,
  RelayUploadEnd,
  RelayUploadError,
  RelayUploadStart,
} from "@yep-anywhere/shared";
import {
  UploadChunkError,
  decodeUploadChunkPayload,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { AttachmentStagingService } from "../uploads/AttachmentStagingService.js";
import type { UploadManager } from "../uploads/manager.js";
import type { SendFn } from "./ws-relay-connection-state.js";

/** Progress report interval in bytes (64KB) */
const PROGRESS_INTERVAL = 64 * 1024;

/** Tracks an active upload over WebSocket relay */
export interface RelayUploadState {
  /** Client-provided upload ID */
  clientUploadId: string;
  /** Upload storage backend */
  uploadKind: "session" | "draft-staging";
  stagingService?: AttachmentStagingService;
  /** Server-generated upload ID from UploadManager */
  serverUploadId: string;
  /** Expected total size */
  expectedSize: number;
  /** Bytes received (for offset validation) */
  bytesReceived: number;
  /** Last progress report sent */
  lastProgressReport: number;
  /** Pending chunk write promises (awaited before completing upload) */
  pendingWrites: Promise<void>[];
}

function relayUploadErrorCode(error: unknown): string | undefined {
  if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOSPC") {
    return "DISK_FULL";
  }
  return undefined;
}

function relayUploadError(
  uploadId: string,
  error: string,
  cause: unknown,
): RelayUploadError {
  const code = relayUploadErrorCode(cause);
  return {
    type: "upload_error",
    uploadId,
    error,
    ...(code ? { code } : {}),
  };
}

async function writeRelayUploadChunk(
  state: RelayUploadState,
  chunk: Buffer,
  uploadManager: UploadManager,
  attachmentStagingService?: AttachmentStagingService,
): Promise<number> {
  if (state.uploadKind === "draft-staging") {
    attachmentStagingService = state.stagingService ?? attachmentStagingService;
    if (!attachmentStagingService) {
      throw new Error("Attachment staging is unavailable");
    }
    return attachmentStagingService.writeChunk(state.serverUploadId, chunk);
  }

  return uploadManager.writeChunk(state.serverUploadId, chunk);
}

async function cancelRelayUpload(
  state: RelayUploadState,
  uploadManager: UploadManager,
  attachmentStagingService?: AttachmentStagingService,
): Promise<void> {
  if (state.uploadKind === "draft-staging") {
    await (state.stagingService ?? attachmentStagingService)?.cancelUpload(
      state.serverUploadId,
    );
    return;
  }

  await uploadManager.cancelUpload(state.serverUploadId);
}

/**
 * Handle upload_start message.
 */
export async function handleUploadStart(
  uploads: Map<string, RelayUploadState>,
  msg: RelayUploadStart,
  send: SendFn,
  uploadManager: UploadManager,
): Promise<void> {
  const {
    uploadId,
    projectId,
    sessionId,
    filename,
    size,
    mimeType,
    width,
    height,
  } = msg;

  if (uploads.has(uploadId)) {
    send({
      type: "upload_error",
      uploadId,
      error: "Upload ID already in use",
    });
    return;
  }

  try {
    const { uploadId: serverUploadId } = await uploadManager.startUpload(
      projectId,
      sessionId,
      filename,
      size,
      mimeType,
      undefined,
      width !== undefined && height !== undefined
        ? { width, height }
        : undefined,
    );

    uploads.set(uploadId, {
      clientUploadId: uploadId,
      uploadKind: "session",
      serverUploadId,
      expectedSize: size,
      bytesReceived: 0,
      lastProgressReport: 0,
      pendingWrites: [],
    });

    send({ type: "upload_progress", uploadId, bytesReceived: 0 });

    console.log(
      `[WS Relay] Upload started: ${uploadId} (${filename}, ${size} bytes)`,
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to start upload";
    send(relayUploadError(uploadId, message, err));
  }
}

/**
 * Handle staged_upload_start message.
 */
export async function handleStagedUploadStart(
  uploads: Map<string, RelayUploadState>,
  msg: RelayStagedUploadStart,
  send: SendFn,
  attachmentStagingService?: AttachmentStagingService,
): Promise<void> {
  const { uploadId, batchId, filename, size, mimeType, width, height } = msg;

  if (uploads.has(uploadId)) {
    send({
      type: "upload_error",
      uploadId,
      error: "Upload ID already in use",
    });
    return;
  }

  if (!attachmentStagingService) {
    send({
      type: "upload_error",
      uploadId,
      error: "Attachment staging is unavailable",
    });
    return;
  }

  try {
    const { uploadId: serverUploadId } =
      await attachmentStagingService.startDraftUpload({
        batchId,
        originalName: filename,
        size,
        mimeType,
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
      });

    uploads.set(uploadId, {
      clientUploadId: uploadId,
      uploadKind: "draft-staging",
      stagingService: attachmentStagingService,
      serverUploadId,
      expectedSize: size,
      bytesReceived: 0,
      lastProgressReport: 0,
      pendingWrites: [],
    });

    send({ type: "upload_progress", uploadId, bytesReceived: 0 });

    console.log(
      `[WS Relay] Staged upload started: ${uploadId} (${filename}, ${size} bytes)`,
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to start staged upload";
    send(relayUploadError(uploadId, message, err));
  }
}

/**
 * Handle upload_chunk message.
 */
export async function handleUploadChunk(
  uploads: Map<string, RelayUploadState>,
  msg: RelayUploadChunk,
  send: SendFn,
  uploadManager: UploadManager,
  attachmentStagingService?: AttachmentStagingService,
): Promise<void> {
  const { uploadId, offset, data } = msg;

  const state = uploads.get(uploadId);
  if (!state) {
    send({ type: "upload_error", uploadId, error: "Upload not found" });
    return;
  }

  if (offset !== state.bytesReceived) {
    send({
      type: "upload_error",
      uploadId,
      error: `Invalid offset: expected ${state.bytesReceived}, got ${offset}`,
    });
    return;
  }

  // Track this write so handleUploadEnd can wait for it
  let writeResolve!: () => void;
  const writeTracker = new Promise<void>((resolve) => {
    writeResolve = resolve;
  });
  state.pendingWrites.push(writeTracker);

  try {
    const chunk = Buffer.from(data, "base64");
    const bytesReceived = await writeRelayUploadChunk(
      state,
      chunk,
      uploadManager,
      attachmentStagingService,
    );

    state.bytesReceived = bytesReceived;

    if (
      bytesReceived - state.lastProgressReport >= PROGRESS_INTERVAL ||
      bytesReceived === state.expectedSize
    ) {
      send({ type: "upload_progress", uploadId, bytesReceived });
      state.lastProgressReport = bytesReceived;
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to write chunk";
    send(relayUploadError(uploadId, message, err));
    uploads.delete(uploadId);
    try {
      await cancelRelayUpload(state, uploadManager, attachmentStagingService);
    } catch {
      // Ignore cleanup errors
    }
  } finally {
    writeResolve?.();
  }
}

/**
 * Handle binary upload chunk (format 0x02).
 * Payload format: [16 bytes UUID][8 bytes offset big-endian][chunk data]
 */
export async function handleBinaryUploadChunk(
  uploads: Map<string, RelayUploadState>,
  payload: Uint8Array,
  send: SendFn,
  uploadManager: UploadManager,
  attachmentStagingService?: AttachmentStagingService,
): Promise<void> {
  let uploadId: string;
  let offset: number;
  let data: Uint8Array;
  try {
    ({ uploadId, offset, data } = decodeUploadChunkPayload(payload));
  } catch (e) {
    const message =
      e instanceof UploadChunkError
        ? `Invalid upload chunk: ${e.message}`
        : "Invalid binary upload chunk format";
    console.warn(`[WS Relay] ${message}`, e);
    send({
      type: "response",
      id: "binary-upload-error",
      status: 400,
      body: { error: message },
    });
    return;
  }

  const state = uploads.get(uploadId);
  if (!state) {
    send({ type: "upload_error", uploadId, error: "Upload not found" });
    return;
  }

  if (offset !== state.bytesReceived) {
    send({
      type: "upload_error",
      uploadId,
      error: `Invalid offset: expected ${state.bytesReceived}, got ${offset}`,
    });
    return;
  }

  // Track this write so handleUploadEnd can wait for it
  let writeResolve!: () => void;
  const writeTracker = new Promise<void>((resolve) => {
    writeResolve = resolve;
  });
  state.pendingWrites.push(writeTracker);

  try {
    const bytesReceived = await writeRelayUploadChunk(
      state,
      Buffer.from(data),
      uploadManager,
      attachmentStagingService,
    );

    state.bytesReceived = bytesReceived;

    if (
      bytesReceived - state.lastProgressReport >= PROGRESS_INTERVAL ||
      bytesReceived === state.expectedSize
    ) {
      send({ type: "upload_progress", uploadId, bytesReceived });
      state.lastProgressReport = bytesReceived;
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to write chunk";
    send(relayUploadError(uploadId, message, err));
    uploads.delete(uploadId);
    try {
      await cancelRelayUpload(state, uploadManager, attachmentStagingService);
    } catch {
      // Ignore cleanup errors
    }
  } finally {
    writeResolve?.();
  }
}

/**
 * Handle upload_end message.
 */
export async function handleUploadEnd(
  uploads: Map<string, RelayUploadState>,
  msg: RelayUploadEnd,
  send: SendFn,
  uploadManager: UploadManager,
  attachmentStagingService?: AttachmentStagingService,
): Promise<void> {
  const { uploadId } = msg;

  const state = uploads.get(uploadId);
  if (!state) {
    send({ type: "upload_error", uploadId, error: "Upload not found" });
    return;
  }

  // Wait for any pending chunk writes to complete before finalizing
  await Promise.all(state.pendingWrites);

  try {
    if (state.uploadKind === "draft-staging") {
      attachmentStagingService =
        state.stagingService ?? attachmentStagingService;
      if (!attachmentStagingService) {
        throw new Error("Attachment staging is unavailable");
      }
      const stagedRef = await attachmentStagingService.completeUpload(
        state.serverUploadId,
      );
      uploads.delete(uploadId);
      send({
        type: "upload_complete",
        uploadId,
        stagedRef,
        batchId: stagedRef.batchId,
      });
      getLogger().debug(
        `[WS Relay] Staged upload complete: ${uploadId} (${stagedRef.size} bytes)`,
      );
      return;
    }

    const file = await uploadManager.completeUpload(state.serverUploadId);
    uploads.delete(uploadId);
    send({ type: "upload_complete", uploadId, file });
    getLogger().debug(
      `[WS Relay] Upload complete: ${uploadId} (${file.size} bytes)`,
    );
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Failed to complete upload";
    send(relayUploadError(uploadId, message, err));
    uploads.delete(uploadId);
    try {
      await cancelRelayUpload(state, uploadManager, attachmentStagingService);
    } catch {
      // Ignore cleanup errors
    }
  }
}

/**
 * Clean up all active uploads for a connection.
 */
export async function cleanupUploads(
  uploads: Map<string, RelayUploadState>,
  uploadManager: UploadManager,
  attachmentStagingService?: AttachmentStagingService,
): Promise<void> {
  for (const [clientId, state] of uploads) {
    try {
      await cancelRelayUpload(state, uploadManager, attachmentStagingService);
      console.log(`[WS Relay] Cancelled upload on disconnect: ${clientId}`);
    } catch (err) {
      console.error(`[WS Relay] Error cancelling upload ${clientId}:`, err);
    }
  }
  uploads.clear();
}
