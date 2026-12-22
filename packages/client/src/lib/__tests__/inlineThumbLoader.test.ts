// @vitest-environment node

import "fake-indexeddb/auto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { loadCachedThumbnail, loadInlineThumbnail } from "../inlineThumbLoader";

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

  it("reuses the thumbnail of a stored image without a request", async () => {
    fetchResponse.mockResolvedValueOnce(thumbnail("small", '"1"'));
    expect(await (await load(UPLOAD)).text()).toBe("small");
    expect(fetchResponse.mock.lastCall?.[0]).toBe(
      "/projects/p/sessions/s/upload/image.png?w=480",
    );
    await cached(UPLOAD, "small");

    expect(await (await load(UPLOAD)).text()).toBe("small");
    expect(fetchResponse).toHaveBeenCalledTimes(1);
  });

  it("revalidates the thumbnail of a file that can change", async () => {
    fetchResponse.mockResolvedValueOnce(thumbnail("old", '"1"'));
    await load(FILE);
    await cached(FILE, "old");

    fetchResponse.mockResolvedValueOnce(new Response(null, { status: 304 }));
    expect(await (await load(FILE)).text()).toBe("old");
    expect(fetchResponse.mock.lastCall).toEqual([
      "/local-image?path=%2Ftmp%2Fplot.png&w=480",
      expect.objectContaining({ headers: { "If-None-Match": '"1"' } }),
    ]);

    fetchResponse.mockResolvedValueOnce(thumbnail("new", '"2"'));
    expect(await (await load(FILE)).text()).toBe("new");
    await cached(FILE, "new");
  });

  it("shows an unresized original without caching it", async () => {
    fetchResponse.mockImplementation(
      async () =>
        new Response("original", {
          headers: { "Content-Type": "image/png", ETag: 'W/"1"' },
        }),
    );
    expect(await (await load(UPLOAD)).text()).toBe("original");
    expect(await (await load(UPLOAD)).text()).toBe("original");
    expect(fetchResponse).toHaveBeenCalledTimes(2);
    expect(await loadCachedThumbnail(sourceKey, UPLOAD)).toBeNull();
  });

  it("does not show a cached thumbnail once the server refuses the file", async () => {
    fetchResponse.mockResolvedValueOnce(thumbnail("old", '"1"'));
    await load(FILE);
    await cached(FILE, "old");
    fetchResponse.mockResolvedValueOnce(new Response("", { status: 403 }));
    await expect(load(FILE)).rejects.toMatchObject({ status: 403 });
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
