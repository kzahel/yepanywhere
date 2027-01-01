import { readMediaContentLength } from "./mediaDownloadProgress";
import { toSourceTransportApiPath } from "./sourceTransportPaths";
import type { SourceTransport } from "./transport/types";
import { generateUUID } from "./uuid";

// The worker serves this path under its registration scope.
const STREAMED_MEDIA_PATH = "__ya-media";
const REGISTRATION_TIMEOUT_MS = 2_000;
const KEEPALIVE_INTERVAL_MS = 10_000;
const DEFAULT_MAX_CHUNK_BYTES = 2 * 1024 * 1024;

export interface StreamedMediaHandle {
  url: string;
  release: () => void;
}

export interface StreamedMediaActivity {
  type: "start" | "progress" | "end";
  requestId: number;
  method: "GET" | "HEAD";
  range: string | null;
  loaded: number;
  /** Length of this response body, which can be a range of the full file. */
  total: number | null;
}

interface StreamedMediaOptions {
  /** Gives up on a registration the worker has not confirmed yet. */
  signal?: AbortSignal;
  contentType?: string;
  onActivity?: (event: StreamedMediaActivity) => void;
  maxChunkBytes?: number;
}

interface MediaRequest {
  type: "request";
  requestId: number;
  method: "GET" | "HEAD";
  range: string | null;
}

type WorkerMessage = { type: "registered" | "expired" } | MediaRequest;

export function clampRangeHeader(
  range: string | null,
  maxChunkBytes = DEFAULT_MAX_CHUNK_BYTES,
): string | null {
  if (range === null) return null;
  const [, start, end] = /^bytes=(\d+)-(\d*)$/i.exec(range) ?? [];
  if (start === undefined) return range;

  const size =
    Number.isSafeInteger(maxChunkBytes) && maxChunkBytes > 0
      ? maxChunkBytes
      : DEFAULT_MAX_CHUNK_BYTES;
  const limit = BigInt(start) + BigInt(size) - 1n;
  return !end || BigInt(end) > limit ? `bytes=${start}-${limit}` : range;
}

export function canStreamViewerMedia(): boolean {
  return (
    typeof navigator !== "undefined" &&
    navigator.serviceWorker?.controller != null &&
    typeof MessageChannel === "function"
  );
}

export async function fetchStreamedMediaResponse(
  apiPath: string,
  transport: SourceTransport,
  {
    signal,
    range,
    method,
  }: {
    signal?: AbortSignal;
    range?: string | null;
    method?: "GET" | "HEAD";
  },
): Promise<Response> {
  const path = toSourceTransportApiPath(apiPath);
  const init =
    range == null ? { signal } : { signal, headers: { Range: range } };
  if (method === "HEAD")
    return transport.fetchResponse(path, { ...init, method });
  if (!transport.fetchStream)
    throw new Error("Media transport cannot stream responses");
  return transport.fetchStream(path, init);
}

export async function registerStreamedMedia(
  apiPath: string,
  fileName: string,
  transport: SourceTransport,
  options?: StreamedMediaOptions,
): Promise<StreamedMediaHandle | null> {
  if (
    !canStreamViewerMedia() ||
    !transport.capabilities.streamedResponses ||
    !transport.fetchStream
  ) {
    return null;
  }
  const serviceWorker = navigator.serviceWorker;
  const worker = serviceWorker.controller;
  const signal = options?.signal;
  if (!worker || signal?.aborted) return null;

  const id = generateUUID();
  const { port1: port, port2: workerPort } = new MessageChannel();
  const activeRequests = new Set<() => void>();

  return new Promise((resolve) => {
    let released = false;
    let registered = false;
    let sent = false;
    let url: string;
    let timer: ReturnType<typeof setTimeout>;

    function release() {
      if (released) return;
      released = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", release);
      window.removeEventListener("pagehide", release);
      serviceWorker.removeEventListener("controllerchange", release);
      for (const cancel of activeRequests) cancel();
      try {
        if (sent)
          worker?.postMessage({ type: "streamed-media-unregister", id });
        else workerPort.close();
      } catch {
        // An unreachable worker drops the registration on expiry.
      }
      port.close();
      resolve(null);
    }

    function keepalive() {
      try {
        worker?.postMessage({ type: "streamed-media-keepalive", id });
        timer = setTimeout(keepalive, KEEPALIVE_INTERVAL_MS);
      } catch {
        release();
      }
    }

    port.onmessage = (event: MessageEvent<WorkerMessage>) => {
      const message = event.data;
      if (released) {
        event.ports[0]?.close();
        return;
      }
      if (message.type === "registered" && !registered) {
        registered = true;
        clearTimeout(timer);
        timer = setTimeout(keepalive, KEEPALIVE_INTERVAL_MS);
        signal?.removeEventListener("abort", release);
        resolve({ url, release });
      } else if (message.type === "request" && event.ports[0]) {
        serveMediaRequest(
          apiPath,
          transport,
          message,
          event.ports[0],
          activeRequests,
          options,
        );
      } else if (message.type === "expired") {
        release();
      }
    };
    port.onmessageerror = release;
    port.addEventListener("close", release);
    signal?.addEventListener("abort", release, { once: true });
    // Not beforeunload: a download link or a cancelled navigation fires that
    // too, and leaves the viewer open on a URL that no longer answers.
    window.addEventListener("pagehide", release);
    serviceWorker.addEventListener("controllerchange", release);
    timer = setTimeout(release, REGISTRATION_TIMEOUT_MS);

    void serviceWorker.ready
      .then(({ scope }) => {
        if (released) return;
        const name =
          !fileName || fileName === "." || fileName === ".."
            ? "media"
            : fileName;
        url = new URL(
          `${STREAMED_MEDIA_PATH}/${id}/${encodeURIComponent(name)}`,
          scope,
        ).href;
        worker.postMessage({ type: "streamed-media-register", id, fileName }, [
          workerPort,
        ]);
        sent = true;
      })
      .catch(release);
  });
}

function serveMediaRequest(
  apiPath: string,
  transport: SourceTransport,
  request: MediaRequest,
  port: MessagePort,
  activeRequests: Set<() => void>,
  options?: StreamedMediaOptions,
): void {
  const abort = new AbortController();
  const { method, requestId } = request;
  const range = clampRangeHeader(request.range, options?.maxChunkBytes);
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let finished = false;
  let responded = false;
  let loaded = 0;
  let total: number | null = null;

  const notify = (type: StreamedMediaActivity["type"]) => {
    try {
      options?.onActivity?.({ type, requestId, method, range, loaded, total });
    } catch {
      // Status observers do not own the request lifecycle.
    }
  };
  const finish = (cancelBody: boolean) => {
    if (finished) return;
    finished = true;
    activeRequests.delete(cancel);
    if (cancelBody) {
      abort.abort();
      void reader?.cancel().catch(() => undefined);
    }
    reader?.releaseLock();
    port.close();
    notify("end");
  };
  const cancel = () => finish(true);

  function postResponse(status: number, headers: Headers, hasBody: boolean) {
    if (
      status >= 200 &&
      status < 300 &&
      !headers.has("content-type") &&
      options?.contentType
    ) {
      headers.set("content-type", options.contentType);
    }
    total = readMediaContentLength(headers);
    port.postMessage({
      type: "response",
      status,
      headers: [...headers],
      hasBody,
    });
    responded = true;
  }

  const fail = (error: unknown) => {
    if (finished) return;
    // RelayProtocol rejects for HTTP errors and attaches the upstream headers.
    if (
      !responded &&
      error instanceof Error &&
      "status" in error &&
      typeof error.status === "number" &&
      error.status >= 400 &&
      error.status <= 599
    ) {
      const headers =
        "headers" in error && error.headers instanceof Headers
          ? error.headers
          : new Headers();
      postResponse(error.status, new Headers(headers), false);
    } else {
      port.postMessage({
        type: "error",
        message:
          error instanceof Error ? error.message : "Media transfer failed",
      });
    }
    finish(true);
  };

  async function pull(bodyReader: ReadableStreamDefaultReader<Uint8Array>) {
    const { done, value } = await bodyReader.read();
    if (finished) return;
    if (done) {
      port.postMessage({ type: "done" });
      finish(false);
      return;
    }
    loaded += value.byteLength;
    const bytes =
      value.byteOffset === 0 &&
      value.byteLength === value.buffer.byteLength &&
      value.buffer instanceof ArrayBuffer
        ? value
        : value.slice();
    port.postMessage({ type: "chunk", bytes }, [bytes.buffer]);
    notify("progress");
  }

  async function open() {
    const response = await fetchStreamedMediaResponse(apiPath, transport, {
      method,
      range,
      signal: abort.signal,
    });
    // A server that ignores the range sends the whole file for every one of
    // them. Failing here lets the player's owner load that file only once.
    const ignoredRange =
      method === "GET" &&
      range !== null &&
      response.ok &&
      response.status !== 206;
    if (finished || ignoredRange || method === "HEAD") {
      void response.body?.cancel().catch(() => undefined);
      if (finished) return;
      if (ignoredRange)
        throw new Error("Media server ignored the requested range");
    } else {
      reader = response.body?.getReader();
    }
    postResponse(
      response.status,
      new Headers(response.headers),
      reader !== undefined,
    );
    if (!reader) finish(false);
  }

  activeRequests.add(cancel);
  port.addEventListener("close", cancel);
  port.onmessageerror = cancel;
  port.onmessage = (event) => {
    if (event.data?.type === "cancel") cancel();
    else if (!finished && event.data?.type === "pull" && reader)
      void pull(reader).catch(fail);
  };
  notify("start");
  if (!finished) void open().catch(fail);
}
