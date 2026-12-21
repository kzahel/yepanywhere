// @vitest-environment node

import { IDBFactory, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createMediaThumbCache, mediaThumbCacheKey } from "../mediaThumbCache";

describe("media thumbnail cache", () => {
  beforeEach(() => vi.stubGlobal("indexedDB", new IDBFactory()));
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("isolates sources and widths and touches the metadata store on a hit", async () => {
    const cache = createMediaThumbCache();
    const local = mediaThumbCacheKey("host", "relay:same-item", 360);
    const relay = mediaThumbCacheKey("host:relay", "same-item", 360);
    expect(await cache.load(local)).toBeNull();
    const write = vi.spyOn(IDBObjectStore.prototype, "put");
    await cache.store(local, new Blob(["local"]));
    await cache.store(relay, new Blob(["relay"]));
    expect(
      write.mock.contexts.map((store) => (store as IDBObjectStore).name),
    ).toContain("blobs");
    write.mockClear();

    expect(await (await cache.load(local))?.text()).toBe("local");
    expect(await (await cache.load(relay))?.text()).toBe("relay");
    expect(
      await cache.load(mediaThumbCacheKey("host", "relay:same-item", 240)),
    ).toBeNull();
    expect(
      write.mock.contexts.map((store) => (store as IDBObjectStore).name),
    ).toEqual(["metadata", "metadata"]);
    expect(
      write.mock.calls.every(([record]) => !(record instanceof Blob)),
    ).toBe(true);
  });

  it("evicts the least recently accessed blob even across concurrent writes", async () => {
    let time = 0;
    vi.spyOn(Date, "now").mockImplementation(() => ++time);
    const first = createMediaThumbCache(8);
    const second = createMediaThumbCache(8);
    const a = new Blob(["aaaa"]);
    const b = new Blob(["bbbb"]);
    const c = new Blob(["cccc"]);
    await first.store("b", b);
    await first.store("a", a);
    await first.load("b");
    await Promise.all([first.store("c", c), second.store("c", c)]);

    expect(await first.load("a")).toBeNull();
    expect(await (await first.load("b"))?.text()).toBe("bbbb");
    expect(await (await second.load("c"))?.text()).toBe("cccc");
    await first.store("too-large", new Blob(["123456789"]));
    expect(await first.load("too-large")).toBeNull();
    expect(await first.load("b")).not.toBeNull();
  });

  it("ignores expired entries and works without IndexedDB", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const cache = createMediaThumbCache();
    await cache.store("a", new Blob(["x"]));
    now.mockReturnValue(24 * 60 * 60 * 1000);
    expect(await cache.load("a")).toBeNull();

    vi.stubGlobal("indexedDB", undefined);
    const unavailable = createMediaThumbCache();
    await expect(
      unavailable.store("a", new Blob(["x"])),
    ).resolves.toBeUndefined();
    expect(await unavailable.load("a")).toBeNull();
  });

  it("clears entries for one source without touching another and resets the byte budget", async () => {
    const cache = createMediaThumbCache(12);
    const localA = mediaThumbCacheKey("local", "a", 360);
    const localB = mediaThumbCacheKey("local", "b", 360);
    const remote = mediaThumbCacheKey("relay:host", "a", 360);
    await cache.store(localA, new Blob(["1234"]));
    await cache.store(localB, new Blob(["5678"]));
    await cache.store(remote, new Blob(["9012"]));

    await cache.clear("local");
    expect(await cache.load(localA)).toBeNull();
    expect(await cache.load(localB)).toBeNull();
    expect(await (await cache.load(remote))?.text()).toBe("9012");

    // Reclaimed budget lets new local blobs fit without evicting remote.
    await cache.store(localA, new Blob(["abcd1234"]));
    expect(await (await cache.load(localA))?.text()).toBe("abcd1234");
    expect(await (await cache.load(remote))?.text()).toBe("9012");

    await cache.clear();
    expect(await cache.load(localA)).toBeNull();
    expect(await cache.load(remote)).toBeNull();
  });
});
