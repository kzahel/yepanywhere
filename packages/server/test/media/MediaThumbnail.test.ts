import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { MediaThumbnailService } from "../../src/media/MediaThumbnailService.js";

it("generates width-bucketed WebP, coalesces reads and evicts least recently used files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "media-thumbnails-"));
  try {
    const original = await sharp({
      create: {
        width: 800,
        height: 400,
        channels: 3,
        background: "#8e52c7",
      },
    })
      .png()
      .toBuffer();
    const source = vi.fn(async () => original);
    const sample = await new MediaThumbnailService(dir, 0).get(
      "source",
      320,
      "image/png",
      source,
    );
    expect(await sharp(sample!.bytes).metadata()).toMatchObject({
      format: "webp",
      width: 360,
      height: 180,
    });
    const thumbnails = new MediaThumbnailService(dir, sample!.bytes.length * 2);
    const get = (validator: string) =>
      thumbnails.get(validator, 360, "image/png", source);
    const [first, joined] = await Promise.all([get("first"), get("first")]);
    expect(joined?.etag).toBe(first?.etag);
    expect(source).toHaveBeenCalledTimes(2);
    const second = await get("second");
    await get("first");
    const third = await get("third");
    const files = await readdir(join(dir, "cache", "media-thumbs"));
    expect(files.sort()).toEqual(
      [first, third].map((thumb) => `${thumb!.etag.slice(1, -1)}.webp`).sort(),
    );
    expect(files).not.toContain(`${second!.etag.slice(1, -1)}.webp`);
    expect(source).toHaveBeenCalledTimes(4);
    const reopened = new MediaThumbnailService(dir);
    expect((await reopened.get("first", 360, "image/png", source))?.etag).toBe(
      first?.etag,
    );
    expect(source).toHaveBeenCalledTimes(4);
    expect(
      await thumbnails.get("old", 240, "image/svg+xml", source),
    ).toBeUndefined();
    expect(
      await thumbnails.get("broken", 240, "image/png", async () =>
        Buffer.from("bad"),
      ),
    ).toBeUndefined();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
