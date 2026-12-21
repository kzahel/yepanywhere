import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { MediaThumbnailService } from "../../src/media/MediaThumbnailService.js";
import {
  clearFfmpegProbeCache,
  detectFfmpeg,
  extractVideoFramePng,
} from "../../src/media/ffmpeg-thumbnail.js";

const execFileAsync = promisify(execFile);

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

it("reports stats without creating the cache directory, clears cached files, and prevents stale renders from repopulating", async () => {
  const dir = await mkdtemp(join(tmpdir(), "media-thumbs-clear-"));
  try {
    const thumbnails = new MediaThumbnailService(dir);
    expect(await thumbnails.stats()).toEqual({
      thumbnailCount: 0,
      thumbnailBytes: 0,
    });
    expect(await readdir(dir)).toEqual([]);

    const frame = await sharp({
      create: { width: 320, height: 180, channels: 3, background: "#2b6cb0" },
    })
      .png()
      .toBuffer();

    const videoThumb = await thumbnails.getVideo(
      "video-1",
      360,
      async () => frame,
    );
    expect(videoThumb).toBeTruthy();
    const afterRender = await thumbnails.stats();
    expect(afterRender.thumbnailCount).toBe(1);
    expect(afterRender.thumbnailBytes).toBe(videoThumb!.bytes.length);

    let releaseInFlight!: () => void;
    const inFlightGate = new Promise<void>((resolve) => {
      releaseInFlight = resolve;
    });
    const inFlight = thumbnails.get("in-flight", 360, "image/png", async () => {
      await inFlightGate;
      return frame;
    });
    // Allow get() to register the in-flight render before clearing.
    await new Promise((resolve) => setTimeout(resolve, 10));
    const cleared = await thumbnails.clear();
    expect(cleared).toEqual({
      clearedThumbnails: 1,
      freedBytes: videoThumb!.bytes.length,
    });
    releaseInFlight();
    await inFlight;

    expect(await thumbnails.stats()).toEqual({
      thumbnailCount: 0,
      thumbnailBytes: 0,
    });
    expect(await readdir(join(dir, "cache", "media-thumbs"))).toEqual([]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("detects missing ffmpeg cleanly and extracts a video frame when ffmpeg is available", async () => {
  clearFfmpegProbeCache();
  expect(
    await detectFfmpeg({
      command: "definitely-not-a-real-ffmpeg-binary-yep",
      forceRefresh: true,
    }),
  ).toBe(false);
  expect(
    await extractVideoFramePng("/nonexistent/video.mp4", {
      command: "definitely-not-a-real-ffmpeg-binary-yep",
    }),
  ).toBeUndefined();

  if (!(await detectFfmpeg({ forceRefresh: true }))) return;
  const dir = await mkdtemp(join(tmpdir(), "media-ffmpeg-"));
  try {
    const videoPath = join(dir, "2026-12-21T10:00:00.mp4");
    await execFileAsync("ffmpeg", [
      "-nostdin",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=teal:s=320x180:d=0.2",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      videoPath,
    ]);
    const png = await extractVideoFramePng(videoPath);
    expect(png).toBeTruthy();
    expect(await sharp(png!).metadata()).toMatchObject({
      format: "png",
      width: 320,
      height: 180,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
