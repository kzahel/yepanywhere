import {
  type MediaDownloadProgress,
  readMediaContentLength,
} from "./mediaDownloadProgress";
import { getSourceRuntimeRegistry } from "./sourceRuntime";
import { toSourceTransportApiPath } from "./sourceTransportPaths";
import { fetchStreamedMediaResponse } from "./streamedMedia";

const PROGRESS_INTERVAL_MS = 80;

export async function fetchMediaBlob(
  apiPath: string,
  transport = getSourceRuntimeRegistry().getCurrentSourceRuntime().transport,
  signal?: AbortSignal,
  options?: { onProgress?: (progress: MediaDownloadProgress) => void },
): Promise<Blob> {
  const onProgress = options?.onProgress;
  const { streamedBodies, streamedResponses } = transport.capabilities;
  if (
    (signal || onProgress) &&
    (streamedResponses || streamedBodies) &&
    transport.fetchStream
  ) {
    const response = await fetchStreamedMediaResponse(apiPath, transport, {
      signal,
    });
    return onProgress
      ? collectWithProgress(response, onProgress, signal)
      : response.blob();
  }
  const transportPath = toSourceTransportApiPath(apiPath);
  return signal
    ? transport.fetchBlob(transportPath, signal)
    : transport.fetchBlob(transportPath);
}

async function collectWithProgress(
  response: Response,
  onProgress: (progress: MediaDownloadProgress) => void,
  signal?: AbortSignal,
): Promise<Blob> {
  const total = readMediaContentLength(response.headers);
  const contentType = response.headers.get("content-type") ?? "";
  const reader = response.body?.getReader();
  const chunks: BlobPart[] = [];
  let loaded = 0;
  let lastUpdate = -Infinity;
  let finished = false;
  const cancel = () => {
    void reader?.cancel(signal?.reason).catch(() => undefined);
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    signal?.throwIfAborted();
    while (reader) {
      const { done, value } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      const { buffer, byteOffset, byteLength } = value;
      chunks.push(
        buffer instanceof ArrayBuffer
          ? new Uint8Array(buffer, byteOffset, byteLength)
          : value.slice(),
      );
      loaded += byteLength;
      const now = performance.now();
      if (now - lastUpdate >= PROGRESS_INTERVAL_MS) {
        lastUpdate = now;
        onProgress({ loaded, total });
        signal?.throwIfAborted();
      }
    }
    finished = true;
    onProgress({ loaded, total });
    signal?.throwIfAborted();
    return new Blob(chunks, { type: contentType });
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!finished) cancel();
    reader?.releaseLock();
  }
}
