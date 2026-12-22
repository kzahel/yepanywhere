class RelayResponseProducerInvariantError extends Error {
  constructor() {
    super("Relay response producer emitted an unbounded chunk");
    this.name = "RelayResponseProducerInvariantError";
  }
}

function responseReadAbortError(): Error {
  const error = new Error("Relay response read aborted");
  error.name = "AbortError";
  return error;
}

export async function readResponseBody(
  response: Response,
  options: {
    maxBytes?: number;
    maxProducerChunkBytes?: number;
    signal?: AbortSignal;
  } = {},
): Promise<{ bytes: Uint8Array; overflow: boolean; observedBytes: number }> {
  if (options.signal?.aborted) throw responseReadAbortError();
  if (!response.body) {
    return {
      bytes: new Uint8Array(),
      overflow: false,
      observedBytes: 0,
    };
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let retainedBytes = 0;
  let observedBytes = 0;
  let overflow = false;
  let cancelPromise: Promise<void> | null = null;
  const cancelReader = (reason: string): Promise<void> => {
    cancelPromise ??= reader.cancel(reason).catch(() => undefined);
    return cancelPromise;
  };
  const onAbort = () => {
    void cancelReader("Relay request abandoned");
  };
  options.signal?.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (options.signal?.aborted) throw responseReadAbortError();
      if (done) break;
      const bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
      observedBytes += bytes.byteLength;

      if (
        options.maxProducerChunkBytes !== undefined &&
        bytes.byteLength > options.maxProducerChunkBytes
      ) {
        await cancelReader("Relay response producer chunk exceeded limit");
        throw new RelayResponseProducerInvariantError();
      }
      if (
        options.maxBytes !== undefined &&
        retainedBytes + bytes.byteLength > options.maxBytes
      ) {
        overflow = true;
        await cancelReader("Relay response exceeded limit");
        break;
      }

      if (bytes.byteLength > 0) {
        chunks.push(bytes);
        retainedBytes += bytes.byteLength;
      }
    }
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  if (overflow) {
    return { bytes: new Uint8Array(), overflow, observedBytes };
  }

  const bytes = new Uint8Array(retainedBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, overflow, observedBytes };
}

export async function cancelOversizedResponseBody(
  response: Response,
): Promise<void> {
  await response.body
    ?.cancel("Relay response exceeded declared limit")
    .catch(() => undefined);
}
