// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canStreamViewerMedia,
  clampRangeHeader,
  registerStreamedMedia,
} from "../streamedMedia";
import { FakeSourceTransport } from "../transport/FakeSourceTransport";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("clampRangeHeader", () => {
  it.each([
    [null, null],
    ["bytes=0-1", "bytes=0-1"],
    ["bytes=100-500", "bytes=100-500"],
    ["bytes=0-2097151", "bytes=0-2097151"],
    ["bytes=0-2097152", "bytes=0-2097151"],
    ["bytes=100-", "bytes=100-2097251"],
    ["bytes=9007199254740993-", "bytes=9007199254740993-9007199256838144"],
    ["bytes=-100", "bytes=-100"],
    ["bytes=10-5", "bytes=10-5"],
    ["bytes=0-1,10-", "bytes=0-1,10-"],
  ])("maps %s to %s", (range, expected) => {
    expect(clampRangeHeader(range)).toBe(expected);
  });

  it("clamps both closed and open ranges to the supplied size", () => {
    expect(clampRangeHeader("bytes=100-500", 32)).toBe("bytes=100-131");
    expect(clampRangeHeader("bytes=100-", 1)).toBe("bytes=100-100");
  });
});

function mockServiceWorker(ready: Promise<{ scope: string }>) {
  const postMessage = vi.fn();
  const serviceWorker = Object.assign(new EventTarget(), {
    controller: { postMessage },
    ready,
  });
  vi.stubGlobal("navigator", { serviceWorker });
  vi.stubGlobal("window", new EventTarget());
  return postMessage;
}

function streamingTransport() {
  return Object.assign(
    new FakeSourceTransport({
      capabilities: { sameOriginUrls: false, streamedResponses: true },
    }),
    { fetchStream: vi.fn() },
  );
}

describe("registerStreamedMedia fallback", () => {
  it("requires a controlling worker and a streaming transport", async () => {
    vi.stubGlobal("navigator", { serviceWorker: { controller: null } });
    expect(canStreamViewerMedia()).toBe(false);
    await expect(
      registerStreamedMedia("/file", "a.mp4", streamingTransport()),
    ).resolves.toBeNull();

    const post = mockServiceWorker(
      Promise.resolve({ scope: "https://example.test/" }),
    );
    const transport = new FakeSourceTransport({
      capabilities: { sameOriginUrls: false, streamedResponses: true },
    });
    expect(canStreamViewerMedia()).toBe(true);
    await expect(
      registerStreamedMedia("/file", "a.mp4", transport),
    ).resolves.toBeNull();
    expect(post).not.toHaveBeenCalled();
  });

  it("unregisters when an older worker does not acknowledge, and cleans up its timers", async () => {
    vi.useFakeTimers();
    const post = mockServiceWorker(
      Promise.resolve({ scope: "https://example.test/" }),
    );
    let unacknowledgedPort: MessagePort | undefined;
    post.mockImplementation((_message, ports: MessagePort[] = []) => {
      unacknowledgedPort ??= ports[0];
    });
    const result = registerStreamedMedia(
      "/file",
      "a.mp4",
      streamingTransport(),
    );
    await vi.runAllTimersAsync();
    unacknowledgedPort?.close();
    await expect(result).resolves.toBeNull();
    expect(post.mock.calls.map(([message]) => message.type)).toEqual([
      "streamed-media-register",
      "streamed-media-unregister",
    ]);
    expect(post.mock.calls[1]?.[0].id).toBe(post.mock.calls[0]?.[0].id);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds the wait for a ready registration and ignores readiness after timeout", async () => {
    vi.useFakeTimers();
    let markReady!: (registration: { scope: string }) => void;
    const ready = new Promise<{ scope: string }>((resolve) => {
      markReady = resolve;
    });
    const post = mockServiceWorker(ready);
    const result = registerStreamedMedia(
      "/file",
      "a.mp4",
      streamingTransport(),
    );
    await vi.runAllTimersAsync();
    await expect(result).resolves.toBeNull();
    markReady({ scope: "https://example.test/" });
    await ready;
    expect(post).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("registerStreamedMedia requests", () => {
  const ready = Promise.resolve({ scope: "https://example.test/" });

  it("stops waiting for the worker as soon as its owner gives up", async () => {
    const post = mockServiceWorker(ready);
    const sent = new Promise<MessagePort>((resolve) => {
      post.mockImplementationOnce((_message, [port]: [MessagePort]) =>
        resolve(port),
      );
    });
    const abort = new AbortController();
    const result = registerStreamedMedia(
      "/file",
      "a.mp4",
      streamingTransport(),
      { signal: abort.signal },
    );
    const workerPort = await sent;
    abort.abort();
    await expect(result).resolves.toBeNull();
    expect(post.mock.calls.at(-1)?.[0].type).toBe("streamed-media-unregister");
    workerPort.close();

    await expect(
      registerStreamedMedia("/file", "a.mp4", streamingTransport(), {
        signal: abort.signal,
      }),
    ).resolves.toBeNull();
    expect(post).toHaveBeenCalledTimes(2);
  });

  it("refuses a whole file in answer to a range without reading it", async () => {
    const post = mockServiceWorker(ready);
    let workerPort!: MessagePort;
    post.mockImplementationOnce((_message, [port]: [MessagePort]) => {
      workerPort = port;
      port.start();
      port.postMessage({ type: "registered" });
    });
    const pull = vi.fn();
    const cancel = vi.fn();
    const transport = streamingTransport();
    transport.fetchStream.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({ pull, cancel }, { highWaterMark: 0 }),
          { headers: { "content-length": "5000000" } },
        ),
    );
    const handle = await registerStreamedMedia("/file", "a.mp4", transport);
    const request = (range: string | null) => {
      const { port1, port2 } = new MessageChannel();
      const reply = new Promise<{ type: string; status?: number }>(
        (resolve) => {
          port1.onmessage = ({ data }) => {
            resolve(data);
            port1.close();
          };
        },
      );
      workerPort.postMessage(
        { type: "request", requestId: 1, method: "GET", range },
        [port2],
      );
      return reply;
    };

    expect(await request("bytes=0-")).toMatchObject({ type: "error" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(pull).not.toHaveBeenCalled();
    expect(transport.fetchStream.mock.calls[0]?.[1].signal.aborted).toBe(true);
    // Without a range, the whole file is what was asked for.
    expect(await request(null)).toMatchObject({
      type: "response",
      status: 200,
    });
    handle?.release();
    workerPort.close();
  });
});
