// @vitest-environment jsdom

import { afterEach, expect, it, vi } from "vitest";
import { MediaSlideCache } from "../mediaSlideCache";
import { FakeSourceTransport } from "../transport/FakeSourceTransport";

afterEach(() => vi.unstubAllGlobals());

it("evicts by recency and byte cost while retaining the image on screen", async () => {
  let nextUrl = 0;
  const revoke = vi.fn();
  vi.stubGlobal(
    "URL",
    class extends URL {
      static override createObjectURL = () => `blob:${++nextUrl}`;
      static override revokeObjectURL = revoke;
    },
  );
  const cache = new MediaSlideCache(new FakeSourceTransport(), 3, 6);
  const load = (key: string, bytes: number, foreground = false) =>
    cache.load(
      {
        key,
        path: key,
        mediaType: "image",
        directUrl: null,
        fetchBlob: async () => new Blob([new Uint8Array(bytes)]),
        download: { url: key },
      },
      foreground,
    );

  const shown = await load("shown", 2, true);
  const recent = await load("recent", 1);
  const leastRecent = await load("least-recent", 1);
  expect(cache.get("recent")).toBe(recent);
  const added = await load("added", 1);
  expect(cache.get("least-recent")).toBeUndefined();
  expect(revoke).toHaveBeenCalledWith(leastRecent.url);

  const large = await load("large", 4);
  expect(cache.get("recent")).toBeUndefined();
  expect(cache.get("added")).toBeUndefined();
  expect(cache.get("shown")).toBe(shown);
  expect(cache.get("large")).toBe(large);
  expect(revoke).toHaveBeenCalledWith(recent.url);
  expect(revoke).toHaveBeenCalledWith(added.url);
  expect(revoke).not.toHaveBeenCalledWith(shown.url);

  const oversized = await load("oversized", 7, true);
  expect(cache.get("oversized")).toBe(oversized);
  cache.show(shown);
  expect(cache.has("oversized")).toBe(false);
  expect(revoke).toHaveBeenCalledWith(oversized.url);
  cache.clear();
  expect(revoke.mock.calls.flat().sort()).toEqual([
    "blob:1",
    "blob:2",
    "blob:3",
    "blob:4",
    "blob:5",
    "blob:6",
  ]);
});
