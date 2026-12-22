// @vitest-environment node

import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fetchMediaThumbnail } from "../../api/mediaGalleryClient";
import { loadCachedThumbnail, loadInlineThumbnail } from "../inlineThumbLoader";

const MEDIA = "/api/projects/p/sessions/s/media/handle";
const UPLOAD = "/api/projects/p/sessions/s/upload/image.png";
const FILE = "/api/local-image?path=%2Ftmp%2Fplot.png";

const fetchResponse =
  vi.fn<(path: string, init?: RequestInit) => Promise<Response>>();
const transport = { capabilities: { sameOriginUrls: false }, fetchResponse };
let sourceKey = "";
let sources = 0;

function load(apiPath: string, signal = new AbortController().signal) {
  return loadInlineThumbnail({
    apiPath,
    width: 480,
    sourceKey,
    transport,
    signal,
  });
}

function thumbnail(body: string, etag: string) {
  return new Response(body, {
    headers: {
      "Content-Type": "image/webp",
      "X-Yep-Thumbnail": "1",
      ETag: etag,
    },
  });
}

/** The cache is written behind the returned image. */
function cached(apiPath: string, text: string) {
  return vi.waitFor(async () =>
    expect(await (await loadCachedThumbnail(sourceKey, apiPath))?.text()).toBe(
      text,
    ),
  );
}

describe("inline thumbnail loader", () => {
  beforeEach(() => {
    sourceKey = `source-${++sources}`;
    fetchResponse.mockReset();
  });

  it("reuses the thumbnail of a tool result without a request", async () => {
    fetchResponse.mockResolvedValueOnce(thumbnail("small", '"1"'));
    expect(await (await load(MEDIA)).text()).toBe("small");
    expect(fetchResponse.mock.lastCall?.[0]).toBe(
      "/projects/p/sessions/s/media/handle?w=480",
    );
    await cached(MEDIA, "small");

    expect(await (await load(MEDIA)).text()).toBe("small");
    expect(fetchResponse).toHaveBeenCalledTimes(1);
  });

  it.each([
    [FILE, "/local-image?path=%2Ftmp%2Fplot.png&w=480"],
    [UPLOAD, "/projects/p/sessions/s/upload/image.png?w=480"],
  ])("revalidates %s, whose file can change", async (apiPath, requested) => {
    fetchResponse.mockResolvedValueOnce(thumbnail("old", '"1"'));
    await load(apiPath);
    await cached(apiPath, "old");

    fetchResponse.mockResolvedValueOnce(new Response(null, { status: 304 }));
    expect(await (await load(apiPath)).text()).toBe("old");
    expect(fetchResponse.mock.lastCall).toEqual([
      requested,
      expect.objectContaining({ headers: { "If-None-Match": '"1"' } }),
    ]);

    fetchResponse.mockResolvedValueOnce(thumbnail("new", '"2"'));
    expect(await (await load(apiPath)).text()).toBe("new");
    await cached(apiPath, "new");

    fetchResponse.mockResolvedValueOnce(new Response("", { status: 404 }));
    await expect(load(apiPath)).rejects.toMatchObject({ status: 404 });
  });

  it.each([FILE, MEDIA, UPLOAD])(
    "shows an unmarked original from %s without caching it",
    async (apiPath) => {
      fetchResponse.mockImplementation(
        async () =>
          new Response("original", {
            headers: { "Content-Type": "image/png", ETag: '"strong"' },
          }),
      );
      expect(await (await load(apiPath)).text()).toBe("original");
      expect(await (await load(apiPath)).text()).toBe("original");
      expect(fetchResponse).toHaveBeenCalledTimes(2);
      expect(await loadCachedThumbnail(sourceKey, apiPath)).toBeNull();
    },
  );

  it("accepts an unmarked strong ETag only from the gallery's own route", async () => {
    const signal = new AbortController().signal;
    for (const [etag, isThumbnail] of [
      ['"strong"', true],
      ['W/"weak"', false],
    ] as const) {
      fetchResponse.mockResolvedValueOnce(
        new Response("image", {
          headers: { "Content-Type": "image/webp", ETag: etag },
        }),
      );
      expect(
        await fetchMediaThumbnail("item", 360, transport, signal),
      ).toMatchObject({ isThumbnail });
    }
  });

  it("stops downloading an abandoned image and frees its slot", async () => {
    const cancelled = vi.fn();
    fetchResponse.mockImplementation(
      async () =>
        new Response(
          new ReadableStream({
            start: (controller) => controller.enqueue(new Uint8Array(8)),
            cancel: cancelled,
          }),
          { headers: { "Content-Type": "image/png" } },
        ),
    );
    const abandoned = new AbortController();
    const reads = Array.from({ length: 4 }, (_, index) =>
      load(`${UPLOAD}${index}`, abandoned.signal),
    );
    await vi.waitFor(() => expect(fetchResponse).toHaveBeenCalledTimes(4));
    // Lets each read get past its headers and wait for more of the body.
    await new Promise((resolve) => setTimeout(resolve, 20));

    fetchResponse.mockImplementation(async () => thumbnail("small", '"1"'));
    const next = load(MEDIA);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchResponse).toHaveBeenCalledTimes(4);
    abandoned.abort();
    for (const read of reads) await expect(read).rejects.toThrow();
    expect(cancelled).toHaveBeenCalledTimes(4);
    expect(await (await next).text()).toBe("small");
  });

  it("reads four images per source at a time and drops abandoned ones", async () => {
    const pending: Array<() => void> = [];
    fetchResponse.mockImplementation(
      () =>
        new Promise((resolve) =>
          pending.push(() => resolve(thumbnail("small", '"1"'))),
        ),
    );
    const abandoned = new AbortController();
    const reads = Array.from({ length: 6 }, (_, index) =>
      load(`${UPLOAD}${index}`, index === 4 ? abandoned.signal : undefined),
    );
    await vi.waitFor(() => expect(fetchResponse).toHaveBeenCalledTimes(4));
    // Lets the last two finish their cache lookups and join the queue.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(fetchResponse).toHaveBeenCalledTimes(4);

    abandoned.abort();
    await expect(reads[4]).rejects.toThrow();
    pending[0]?.();
    await vi.waitFor(() => expect(fetchResponse).toHaveBeenCalledTimes(5));
    expect(fetchResponse.mock.lastCall?.[0]).toContain("image.png5");
    for (const finish of pending) finish();
    await Promise.all(reads.filter((_, index) => index !== 4));
  });
});
