// @vitest-environment node

import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchMediaBlob } from "../fetchMediaBlob";
import {
  formatDownloadBytes,
  formatDownloadProgress,
} from "../mediaDownloadProgress";
import { FakeSourceTransport } from "../transport/FakeSourceTransport";
import type { SourceTransport } from "../transport/types";

type FetchStream = NonNullable<SourceTransport["fetchStream"]>;

function makeTransport(stream?: FetchStream) {
  const fetchBlob = vi.fn(async () => new Blob(["fallback"]));
  const transport = new FakeSourceTransport({
    capabilities: { sameOriginUrls: false, streamedResponses: true },
  });
  return Object.assign(transport, { fetchBlob, fetchStream: stream });
}

afterEach(() => vi.restoreAllMocks());

describe("fetchMediaBlob", () => {
  it("collects bytes and reports the first, throttled, and final updates without a signal", async () => {
    vi.spyOn(performance, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(79)
      .mockReturnValueOnce(80)
      .mockReturnValueOnce(81);
    const response = new Response(
      new ReadableStream({
        start(controller) {
          for (const byte of [0, 255, 2, 3])
            controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      }),
      { headers: { "content-type": "application/pdf", "content-length": "4" } },
    );
    const responseBlob = vi.spyOn(response, "blob");
    const fetchStream = vi.fn(async () => response);
    const transport = makeTransport(fetchStream);
    const onProgress = vi.fn();

    const blob = await fetchMediaBlob("/api/media/a", transport, undefined, {
      onProgress,
    });

    expect(fetchStream).toHaveBeenCalledWith("/media/a", { signal: undefined });
    expect(transport.fetchBlob).not.toHaveBeenCalled();
    expect(responseBlob).not.toHaveBeenCalled();
    expect(blob.type).toBe("application/pdf");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(
      Uint8Array.of(0, 255, 2, 3),
    );
    expect(onProgress.mock.calls.flat()).toEqual([
      { loaded: 1, total: 4 },
      { loaded: 3, total: 4 },
      { loaded: 4, total: 4 },
    ]);
  });

  it("reports completion with unknown length for an empty response", async () => {
    const transport = makeTransport(
      async () =>
        new Response(null, { headers: { "content-length": "12, 18" } }),
    );
    const onProgress = vi.fn();
    const blob = await fetchMediaBlob("/media/a", transport, undefined, {
      onProgress,
    });
    expect(blob.size).toBe(0);
    expect(onProgress).toHaveBeenCalledExactlyOnceWith({
      loaded: 0,
      total: null,
    });
  });

  it("cancels a blocked reader, rejects with the abort reason, and skips completion", async () => {
    let markWaiting!: () => void;
    const waiting = new Promise<void>((resolve) => {
      markWaiting = resolve;
    });
    let requested = false;
    const cancel = vi.fn();
    const body = new ReadableStream(
      {
        pull(controller) {
          if (requested) markWaiting();
          else {
            requested = true;
            controller.enqueue(Uint8Array.of(3));
          }
        },
        cancel,
      },
      { highWaterMark: 0 },
    );
    const transport = makeTransport(async () => new Response(body));
    const abort = new AbortController();
    const onProgress = vi.fn();
    const result = fetchMediaBlob("/media/a", transport, abort.signal, {
      onProgress,
    });
    const reason = new DOMException("Closed viewer", "AbortError");
    const stopped = expect(result).rejects.toBe(reason);
    await waiting;
    abort.abort(reason);
    await stopped;
    expect(cancel).toHaveBeenCalledExactlyOnceWith(reason);
    expect(body.locked).toBe(false);
    expect(onProgress).toHaveBeenCalledExactlyOnceWith({
      loaded: 1,
      total: null,
    });
  });

  it("keeps the Blob shortcut and forwards the signal to the non-streaming fallback", async () => {
    const signal = new AbortController().signal;
    const response = new Response("stream");
    const fetchStream = vi.fn(async () => response);
    const streamed = makeTransport(fetchStream);
    expect(await (await fetchMediaBlob("/api/media/a", streamed)).text()).toBe(
      "fallback",
    );
    expect(fetchStream).not.toHaveBeenCalled();
    expect(streamed.fetchBlob).toHaveBeenCalledWith("/media/a");
    expect(
      await (await fetchMediaBlob("/api/media/a", streamed, signal)).text(),
    ).toBe("stream");
    expect(fetchStream).toHaveBeenCalledExactlyOnceWith("/media/a", { signal });

    const nonStreamed = makeTransport();
    const onProgress = vi.fn();
    expect(
      await (
        await fetchMediaBlob("/api/media/a", nonStreamed, signal, {
          onProgress,
        })
      ).text(),
    ).toBe("fallback");
    expect(nonStreamed.fetchBlob).toHaveBeenCalledExactlyOnceWith(
      "/media/a",
      signal,
    );
    expect(onProgress).not.toHaveBeenCalled();
  });
});

describe("media download progress formatting", () => {
  it("uses a common unit for known totals and bytes alone for unknown or zero totals", () => {
    expect(
      formatDownloadProgress({ loaded: 4_404_019, total: 19_503_514 }),
    ).toBe("4.2 / 18.6 MB (23%)");
    expect(formatDownloadProgress({ loaded: 4_404_019, total: null })).toBe(
      "4.2 MB",
    );
    expect(formatDownloadProgress({ loaded: 0, total: 0 })).toBe("0 B");
    expect(formatDownloadBytes(1536)).toBe("1.5 KB");
    expect(formatDownloadBytes(1024 ** 3)).toBe("1 GB");
  });
});
