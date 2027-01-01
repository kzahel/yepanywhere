// @vitest-environment node

import { readFileSync } from "node:fs";
import vm from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRelayApiError } from "../lib/connection/relayApiResponse";
import {
  type StreamedMediaActivity,
  type StreamedMediaHandle,
  registerStreamedMedia,
} from "../lib/streamedMedia";
import { FakeSourceTransport } from "../lib/transport/FakeSourceTransport";
import type { SourceTransport } from "../lib/transport/types";

const source = readFileSync(
  new URL("../../public/sw.js", import.meta.url),
  "utf8",
);
const scope = "https://example.test/remote/";
type Listener = (event: unknown) => unknown;
type FetchStream = NonNullable<SourceTransport["fetchStream"]>;

let handle: StreamedMediaHandle | null = null;
afterEach(() => {
  handle?.release();
  handle = null;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function loadWorker() {
  const listeners = new Map<string, Listener>();
  const worker = {
    postMessage(data: unknown, ports: MessagePort[] = []) {
      void listeners.get("message")?.({
        data,
        ports,
        source: { id: "viewer" },
      });
    },
  };
  const serviceWorker = Object.assign(new EventTarget(), {
    controller: worker,
    ready: Promise.resolve({ scope }),
  });
  const window = new EventTarget();
  vi.stubGlobal("window", window);
  vi.stubGlobal("navigator", { serviceWorker });
  vm.runInNewContext(
    source,
    {
      Date,
      DOMException,
      Headers,
      MessageChannel,
      ReadableStream,
      Response,
      URL,
      clearTimeout,
      setTimeout,
      self: {
        addEventListener: (type: string, listener: Listener) =>
          listeners.set(type, listener),
        registration: { scope },
      },
    },
    { filename: "sw.js" },
  );

  function fetchMedia(url: string, init?: RequestInit): Promise<Response> {
    let response: Response | Promise<Response> | undefined;
    void listeners.get("fetch")?.({
      request: new Request(url, init),
      respondWith: (value: Response | Promise<Response>) => {
        response = value;
      },
    });
    if (!response)
      throw new Error("The service worker did not intercept the request");
    return Promise.resolve(response);
  }
  return { fetchMedia, worker, window };
}

async function register(
  fetchStream: FetchStream,
  options?: {
    fetchResponse?: SourceTransport["fetchResponse"];
    onActivity?: (event: StreamedMediaActivity) => void;
  },
) {
  const transport = Object.assign(
    new FakeSourceTransport({
      capabilities: { sameOriginUrls: false, streamedResponses: true },
      fetchResponse: options?.fetchResponse,
    }),
    { fetchStream },
  );
  handle = await registerStreamedMedia(
    "/api/media/file",
    "My video.mp4",
    transport,
    {
      contentType: "video/mp4",
      onActivity: options?.onActivity,
    },
  );
  if (!handle) throw new Error("Media registration failed");
  return handle;
}

describe("service worker streamed media", () => {
  it("serves repeated GET ranges, a true HEAD, and an HTTP error with upstream headers", async () => {
    const { fetchMedia } = loadWorker();
    const fetchStream = vi.fn<FetchStream>(async (_path, init) => {
      const range = new Headers(init?.headers).get("range");
      if (range === "bytes=99999999-100000000") {
        throw createRelayApiError({
          type: "response",
          id: "unsatisfied",
          status: 416,
          body: null,
          headers: {
            "content-range": "bytes */5000000",
            "accept-ranges": "bytes",
          },
        });
      }
      return new Response(new Uint8Array([5, 9]), {
        status: range ? 206 : 200,
        headers: {
          "content-length": "2",
          "content-disposition": "attachment",
          "accept-ranges": "bytes",
          etag: '"file-v1"',
          ...(range && { "content-range": "bytes 0-1/5000000" }),
        },
      });
    });
    const readHead = vi.fn<SourceTransport["fetchResponse"]>(
      async () =>
        new Response(null, { headers: { "Content-Length": "5000000" } }),
    );
    const activity = vi.fn<(event: StreamedMediaActivity) => void>();
    const { url } = await register(fetchStream, {
      fetchResponse: readHead,
      onActivity: activity,
    });
    expect(url).toMatch(/\/remote\/__ya-media\/[^/]+\/My%20video\.mp4$/);
    const head = await fetchMedia(url, { method: "HEAD" });
    expect(head.body).toBeNull();
    expect(head.headers.get("content-length")).toBe("5000000");
    expect(readHead).toHaveBeenCalledWith(
      "/media/file",
      expect.objectContaining({ method: "HEAD" }),
    );
    expect(fetchStream).not.toHaveBeenCalled();

    const probe = await fetchMedia(url, { headers: { Range: "bytes=0-1" } });
    expect(probe.status).toBe(206);
    expect(Object.fromEntries(probe.headers)).toEqual({
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      "content-length": "2",
      "content-range": "bytes 0-1/5000000",
      "content-security-policy": "sandbox; default-src 'none'",
      "content-type": "video/mp4",
      etag: '"file-v1"',
      "x-content-type-options": "nosniff",
    });
    expect(new Uint8Array(await probe.arrayBuffer())).toEqual(
      new Uint8Array([5, 9]),
    );
    expect(activity).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "progress",
        range: "bytes=0-1",
        loaded: 2,
        total: 2,
      }),
    );

    const next = await fetchMedia(url, { headers: { Range: "bytes=2-" } });
    await next.arrayBuffer();
    expect(fetchStream).toHaveBeenNthCalledWith(
      2,
      "/media/file",
      expect.objectContaining({ headers: { Range: "bytes=2-2097153" } }),
    );
    expect(fetchStream).toHaveBeenNthCalledWith(
      1,
      "/media/file",
      expect.objectContaining({ headers: { Range: "bytes=0-1" } }),
    );

    const error = await fetchMedia(url, {
      headers: { Range: "bytes=99999999-100000000" },
    });
    expect(error.status).toBe(416);
    expect(error.headers.get("content-range")).toBe("bytes */5000000");

    const plain = await fetchMedia(url);
    expect(plain.status).toBe(200);
    await plain.arrayBuffer();
    expect(
      new Headers(fetchStream.mock.calls[3]?.[1]?.headers).has("range"),
    ).toBe(false);
  });

  it("cancels only the scrubbed range with a read pending and aborts the others on pagehide", async () => {
    const { fetchMedia, window } = loadWorker();
    function pausedStream() {
      const pulling = deferred<void>();
      const cancel = vi.fn();
      const body = new ReadableStream<Uint8Array>(
        { pull: () => pulling.resolve(), cancel },
        { highWaterMark: 0 },
      );
      return { body, cancel, pulling };
    }
    const streams = [pausedStream(), pausedStream()] as const;
    const fetchStream = vi.fn<FetchStream>(async (_path, init) => {
      const first = new Headers(init?.headers).get("range") === "bytes=0-1";
      return new Response(streams[first ? 0 : 1].body, { status: 206 });
    });
    const activity = vi.fn<(event: StreamedMediaActivity) => void>();
    const { url } = await register(fetchStream, { onActivity: activity });
    const first = (
      await fetchMedia(url, { headers: { Range: "bytes=0-1" } })
    ).body!.getReader();
    const second = (
      await fetchMedia(url, { headers: { Range: "bytes=2-3" } })
    ).body!.getReader();
    const firstRead = first.read();
    const secondRead = expect(second.read()).rejects.toMatchObject({
      name: "AbortError",
    });
    await Promise.all(streams.map(({ pulling }) => pulling.promise));

    await first.cancel();
    expect(await firstRead).toEqual({ done: true, value: undefined });
    await vi.waitFor(() => expect(streams[0].cancel).toHaveBeenCalledOnce());
    expect(fetchStream.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(fetchStream.mock.calls[1]?.[1]?.signal?.aborted).toBe(false);
    expect(streams[1].cancel).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("pagehide"));
    await secondRead;
    expect(fetchStream.mock.calls[1]?.[1]?.signal?.aborted).toBe(true);
    expect(streams[1].cancel).toHaveBeenCalledOnce();
    expect(
      activity.mock.calls.map(([event]) => [event.type, event.requestId]),
    ).toEqual([
      ["start", 1],
      ["start", 2],
      ["end", 1],
      ["end", 2],
    ]);
    expect((await fetchMedia(url)).status).toBe(404);
  });

  it("propagates request.signal before headers and cancels a body returned after abort", async () => {
    const { fetchMedia } = loadWorker();
    const opening = deferred<void>();
    const late = deferred<Response>();
    const fetchStream = vi.fn<FetchStream>(() => {
      opening.resolve();
      return late.promise;
    });
    const { url } = await register(fetchStream);
    const abort = new AbortController();
    const stopped = expect(
      fetchMedia(url, { signal: abort.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    await opening.promise;
    abort.abort();
    await stopped;
    await vi.waitFor(() =>
      expect(fetchStream.mock.calls[0]?.[1]?.signal?.aborted).toBe(true),
    );
    const cancel = vi.fn();
    late.resolve(new Response(new ReadableStream({ cancel })));
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it("renews live registrations and expires abandoned ones, including pending requests", async () => {
    vi.useFakeTimers();
    const { fetchMedia, worker } = loadWorker();
    const keepalive = vi.spyOn(worker, "postMessage");
    const opening = deferred<void>();
    const fetchStream = vi.fn<FetchStream>(async (_path, init) => {
      opening.resolve();
      await new Promise<void>((resolve) =>
        init?.signal?.addEventListener("abort", () => resolve(), {
          once: true,
        }),
      );
      init?.signal?.throwIfAborted();
      return new Response(null);
    });
    const { url } = await register(fetchStream);
    await vi.advanceTimersByTimeAsync(91_000);
    const stopped = expect(fetchMedia(url)).rejects.toMatchObject({
      name: "AbortError",
    });
    await opening.promise;

    // Simulate keepalives no longer reaching the worker after page loss.
    keepalive.mockImplementation(() => undefined);
    await vi.advanceTimersByTimeAsync(91_000);
    await stopped;
    expect((await fetchMedia(url)).status).toBe(404);
    await vi.waitFor(() =>
      expect(fetchStream.mock.calls[0]?.[1]?.signal?.aborted).toBe(true),
    );
    handle?.release();
    expect(vi.getTimerCount()).toBe(0);
  });
});
