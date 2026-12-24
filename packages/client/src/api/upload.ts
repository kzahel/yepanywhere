import type {
  UploadCancelMessage,
  UploadEndMessage,
  StagedAttachmentRef,
  UploadServerMessage,
  UploadStartMessage,
  UploadedFile,
} from "@yep-anywhere/shared";
import { debugLog } from "../lib/diagnostics/debugLog";

/** Default chunk size (64KB) - matches server progress interval */
const DEFAULT_CHUNK_SIZE = 64 * 1024;
const UPLOAD_BUFFER_HIGH_WATER_BYTES = 512 * 1024;
const UPLOAD_BUFFER_LOW_WATER_BYTES = 256 * 1024;
const UPLOAD_BUFFER_POLL_MS = 16;
const DEFAULT_UPLOAD_MAX_BYTES_PER_SECOND = 2 * 1024 * 1024;
const WS_OPEN = 1;

/** Options for upload functions */
export interface UploadOptions {
  /** Called with bytes uploaded so far */
  onProgress?: (bytesUploaded: number) => void;
  /** AbortSignal for cancellation */
  signal?: AbortSignal;
  /** Chunk size in bytes (default 64KB) */
  chunkSize?: number;
  /** Client-side send cap. 0 disables rate limiting. */
  maxBytesPerSecond?: number;
  /** Actual uploaded image dimensions, if known */
  imageDimensions?: {
    width: number;
    height: number;
  };
}

/** Error thrown when upload fails */
export class UploadError extends Error {
  constructor(
    message: string,
    public code?: string,
  ) {
    super(message);
    this.name = "UploadError";
  }
}

interface UploadMetadata {
  batchId?: string;
  name: string;
  size: number;
  mimeType: string;
  width?: number;
  height?: number;
}

function resolveUploadedFile(msg: UploadServerMessage): UploadedFile {
  if (msg.type === "complete" && "file" in msg) {
    return msg.file;
  }
  throw new UploadError(
    "Upload completed without file metadata",
    "UPLOAD_ERROR",
  );
}

function resolveStagedAttachment(
  msg: UploadServerMessage,
): StagedAttachmentRef {
  if (msg.type === "complete" && "stagedRef" in msg) {
    return msg.stagedRef;
  }
  throw new UploadError(
    "Upload completed without staged attachment metadata",
    "UPLOAD_ERROR",
  );
}

/**
 * Minimal WebSocket interface for testing.
 * Allows mocking without full browser WebSocket.
 */
export interface WebSocketLike {
  readonly readyState: number;
  readonly bufferedAmount?: number;
  send(data: string | ArrayBuffer | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (ev: WebSocketEventMap[K]) => void,
  ): void;
  removeEventListener<K extends keyof WebSocketEventMap>(
    type: K,
    listener: (ev: WebSocketEventMap[K]) => void,
  ): void;
}

/** WebSocket factory function - allows injection for testing */
export type WebSocketFactory = (url: string) => WebSocketLike;

export type BeginCriticalOperation = (label?: string) => () => void;

export interface UploadRuntimeOptions {
  createWebSocket?: WebSocketFactory;
  beginCriticalOperation?: BeginCriticalOperation;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForUploadBackpressure(ws: WebSocketLike): Promise<void> {
  if ((ws.bufferedAmount ?? 0) <= UPLOAD_BUFFER_HIGH_WATER_BYTES) return;

  while (
    ws.readyState === WS_OPEN &&
    (ws.bufferedAmount ?? 0) > UPLOAD_BUFFER_LOW_WATER_BYTES
  ) {
    await wait(UPLOAD_BUFFER_POLL_MS);
  }

  if (ws.readyState !== WS_OPEN) {
    throw new UploadError("WebSocket not connected", "WS_CLOSED");
  }
}

function createUploadRateLimiter(maxBytesPerSecond: number | undefined): {
  waitAfterSend(bytesSent: number): Promise<void>;
} {
  const rate =
    maxBytesPerSecond === undefined
      ? DEFAULT_UPLOAD_MAX_BYTES_PER_SECOND
      : maxBytesPerSecond;
  if (rate <= 0) {
    return { waitAfterSend: async () => {} };
  }

  const startedAt = Date.now();
  let totalSent = 0;
  return {
    async waitAfterSend(bytesSent: number): Promise<void> {
      totalSent += bytesSent;
      const expectedElapsedMs = (totalSent / rate) * 1000;
      const actualElapsedMs = Date.now() - startedAt;
      const delayMs = expectedElapsedMs - actualElapsedMs;
      if (delayMs > 1) {
        await wait(delayMs);
      }
    },
  };
}

/**
 * Low-level upload function that sends chunks via WebSocket.
 * Accepts async iterable of chunks for testability.
 *
 * @param url - WebSocket URL for upload endpoint
 * @param metadata - File metadata (name, size, mimeType)
 * @param chunks - Async iterable of Uint8Array chunks
 * @param options - Upload options (progress callback, abort signal)
 * @param createWebSocket - WebSocket factory (defaults to browser WebSocket)
 * @returns Promise resolving to UploadedFile on success
 */
async function uploadChunksWithCompletion<T>(
  url: string,
  metadata: UploadMetadata,
  chunks: AsyncIterable<Uint8Array>,
  options: UploadOptions = {},
  createWebSocket: WebSocketFactory = (u) => new WebSocket(u) as WebSocketLike,
  beginCriticalOperation: BeginCriticalOperation = () => () => {},
  resolveComplete: (msg: UploadServerMessage) => T,
): Promise<T> {
  const { onProgress, signal } = options;
  const rateLimiter = createUploadRateLimiter(options.maxBytesPerSecond);
  debugLog("[Upload] Starting upload to:", url);
  const endCriticalOperation = beginCriticalOperation("upload");

  return new Promise<T>((resolve, reject) => {
    // Early abort check
    if (signal?.aborted) {
      reject(new UploadError("Upload aborted", "ABORTED"));
      return;
    }

    const ws = createWebSocket(url);
    let aborted = false;
    let resolved = false;

    // Cleanup function
    function cleanup() {
      signal?.removeEventListener("abort", abortHandler);
    }

    // Handle abort signal
    const abortHandler = () => {
      if (resolved) return;
      resolved = true;
      aborted = true;
      cleanup();
      const cancelMsg: UploadCancelMessage = { type: "cancel" };
      try {
        ws.send(JSON.stringify(cancelMsg));
      } catch {
        // Ignore - socket may already be closed
      }
      ws.close(1000, "Aborted by user");
      reject(new UploadError("Upload aborted", "ABORTED"));
    };

    signal?.addEventListener("abort", abortHandler);

    // Handle incoming messages
    const messageHandler = (event: MessageEvent) => {
      try {
        const msg = JSON.parse(event.data) as UploadServerMessage;

        switch (msg.type) {
          case "progress": {
            onProgress?.(msg.bytesReceived);
            break;
          }
          case "complete": {
            resolved = true;
            cleanup();
            ws.close(1000, "Upload complete");
            try {
              resolve(resolveComplete(msg));
            } catch (error) {
              reject(error);
            }
            break;
          }
          case "error": {
            resolved = true;
            cleanup();
            ws.close(1000, "Error received");
            reject(new UploadError(msg.message, msg.code));
            break;
          }
        }
      } catch {
        // Ignore JSON parse errors for non-JSON messages
      }
    };

    const errorHandler = (event: Event) => {
      console.error("[Upload] WebSocket error:", event);
      if (resolved) return;
      resolved = true;
      cleanup();
      reject(new UploadError("WebSocket error", "WS_ERROR"));
    };

    const closeHandler = (event: CloseEvent) => {
      debugLog("[Upload] WebSocket closed:", event.code, event.reason);
      if (resolved) return;
      cleanup();
      // If we haven't resolved/rejected yet, this is unexpected
      if (!aborted) {
        resolved = true;
        reject(
          new UploadError(
            event.reason || "Connection closed unexpectedly",
            "WS_CLOSED",
          ),
        );
      }
    };

    const openHandler = async () => {
      debugLog("[Upload] WebSocket connection opened");
      try {
        // Send start message
        const startMsg: UploadStartMessage = {
          type: "start",
          ...(metadata.batchId !== undefined
            ? { batchId: metadata.batchId }
            : {}),
          name: metadata.name,
          size: metadata.size,
          mimeType: metadata.mimeType,
          ...(metadata.width !== undefined ? { width: metadata.width } : {}),
          ...(metadata.height !== undefined ? { height: metadata.height } : {}),
        };
        ws.send(JSON.stringify(startMsg));

        // Send chunks
        for await (const chunk of chunks) {
          if (aborted) break;
          ws.send(chunk);
          await waitForUploadBackpressure(ws);
          await rateLimiter.waitAfterSend(chunk.length);
        }

        if (!aborted) {
          // Send end message
          const endMsg: UploadEndMessage = { type: "end" };
          ws.send(JSON.stringify(endMsg));
        }
      } catch (err) {
        if (resolved) return;
        resolved = true;
        cleanup();
        ws.close(1000, "Error during upload");
        reject(
          err instanceof UploadError
            ? err
            : new UploadError(
                err instanceof Error ? err.message : "Upload failed",
                "UPLOAD_ERROR",
              ),
        );
      }
    };

    ws.addEventListener("open", () => void openHandler());
    ws.addEventListener("message", messageHandler);
    ws.addEventListener("error", errorHandler);
    ws.addEventListener("close", closeHandler);
  }).finally(endCriticalOperation);
}

export async function uploadChunks(
  url: string,
  metadata: UploadMetadata,
  chunks: AsyncIterable<Uint8Array>,
  options: UploadOptions = {},
  createWebSocket: WebSocketFactory = (u) => new WebSocket(u) as WebSocketLike,
  beginCriticalOperation?: BeginCriticalOperation,
): Promise<UploadedFile> {
  return uploadChunksWithCompletion(
    url,
    metadata,
    chunks,
    options,
    createWebSocket,
    beginCriticalOperation,
    resolveUploadedFile,
  );
}

export async function uploadStagedChunks(
  url: string,
  metadata: UploadMetadata,
  chunks: AsyncIterable<Uint8Array>,
  options: UploadOptions = {},
  createWebSocket: WebSocketFactory = (u) => new WebSocket(u) as WebSocketLike,
  beginCriticalOperation?: BeginCriticalOperation,
): Promise<StagedAttachmentRef> {
  return uploadChunksWithCompletion(
    url,
    metadata,
    chunks,
    options,
    createWebSocket,
    beginCriticalOperation,
    resolveStagedAttachment,
  );
}

/**
 * Async generator that yields chunks from a browser File object.
 * Uses File.slice() to avoid loading entire file into memory.
 *
 * @param file - Browser File object
 * @param chunkSize - Size of each chunk in bytes
 * @yields Uint8Array chunks
 */
export async function* fileToChunks(
  file: File,
  chunkSize: number = DEFAULT_CHUNK_SIZE,
): AsyncGenerator<Uint8Array> {
  let offset = 0;

  while (offset < file.size) {
    const slice = file.slice(offset, offset + chunkSize);
    const buffer = await slice.arrayBuffer();
    yield new Uint8Array(buffer);
    offset += chunkSize;
  }
}

/**
 * Build WebSocket URL for upload endpoint.
 * Exported for cases where URL construction is needed separately.
 *
 * @param projectId - Project ID (URL-encoded)
 * @param sessionId - Session ID
 * @param baseUrl - Optional base URL (defaults to current location)
 * @returns WebSocket URL string
 */
export function buildUploadUrl(
  projectId: string,
  sessionId: string,
  baseUrl?: string,
): string {
  if (baseUrl) {
    const url = new URL(baseUrl);
    const protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${url.host}/api/projects/${projectId}/sessions/${sessionId}/upload/ws`;
  }

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host;
  return `${protocol}//${host}/api/projects/${projectId}/sessions/${sessionId}/upload/ws`;
}

export function buildStagedUploadUrl(baseUrl?: string): string {
  if (baseUrl) {
    const url = new URL(baseUrl);
    const protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return `${protocol}//${url.host}/api/attachments/staging/drafts/upload/ws`;
  }

  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const host = window.location.host;
  return `${protocol}//${host}/api/attachments/staging/drafts/upload/ws`;
}

/**
 * High-level upload function for browser use.
 * Converts File to chunks and calls uploadChunks.
 *
 * @param projectId - Project ID (URL-encoded format)
 * @param sessionId - Session ID
 * @param file - Browser File object to upload
 * @param options - Upload options
 * @returns Promise resolving to UploadedFile
 */
export async function uploadFile(
  projectId: string,
  sessionId: string,
  file: File,
  options: UploadOptions = {},
  runtimeOptions: UploadRuntimeOptions = {},
): Promise<UploadedFile> {
  const { chunkSize = DEFAULT_CHUNK_SIZE, ...restOptions } = options;

  const url = buildUploadUrl(projectId, sessionId);

  const metadata = {
    name: file.name,
    size: file.size,
    mimeType: file.type || "application/octet-stream",
    ...(options.imageDimensions?.width !== undefined
      ? { width: options.imageDimensions.width }
      : {}),
    ...(options.imageDimensions?.height !== undefined
      ? { height: options.imageDimensions.height }
      : {}),
  };

  const chunks = fileToChunks(file, chunkSize);

  return uploadChunks(
    url,
    metadata,
    chunks,
    restOptions,
    runtimeOptions.createWebSocket,
    runtimeOptions.beginCriticalOperation,
  );
}

export async function uploadStagedFile(
  file: File,
  options: UploadOptions & { batchId?: string } = {},
  runtimeOptions: UploadRuntimeOptions = {},
): Promise<StagedAttachmentRef> {
  const { chunkSize = DEFAULT_CHUNK_SIZE, batchId, ...restOptions } = options;

  const url = buildStagedUploadUrl();

  const metadata = {
    ...(batchId !== undefined ? { batchId } : {}),
    name: file.name,
    size: file.size,
    mimeType: file.type || "application/octet-stream",
    ...(options.imageDimensions?.width !== undefined
      ? { width: options.imageDimensions.width }
      : {}),
    ...(options.imageDimensions?.height !== undefined
      ? { height: options.imageDimensions.height }
      : {}),
  };

  const chunks = fileToChunks(file, chunkSize);

  return uploadStagedChunks(
    url,
    metadata,
    chunks,
    restOptions,
    runtimeOptions.createWebSocket,
    runtimeOptions.beginCriticalOperation,
  );
}
