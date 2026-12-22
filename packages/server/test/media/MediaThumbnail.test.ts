import { execFile } from "node:child_process";
import {
  mkdtemp,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MediaThumbnailService } from "../../src/media/MediaThumbnailService.js";
import {
  clearFfmpegProbeCache,
  detectFfmpeg,
  extractVideoFramePng,
} from "../../src/media/ffmpeg-thumbnail.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    utimes: vi.fn(actual.utimes),
    writeFile: vi.fn(actual.writeFile),
  };
});
vi.mock("sharp", async (importOriginal) => {
  const actual = await importOriginal<typeof import("sharp")>();
  return { ...actual, default: vi.fn(actual.default) };
});

const execFileAsync = promisify(execFile);

function png(background = "#2b6cb0") {
  return sharp({
    create: { width: 480, height: 240, channels: 3, background },
  })
    .png()
    .toBuffer();
}

function queuedRenders(thumbnails: MediaThumbnailService): number {
  return (thumbnails as unknown as { waiting: Set<unknown> }).waiting.size;
}

/** A source that reports when its render starts and waits to be released. */
function gatedSource(bytes: Buffer) {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const read = vi.fn(async () => {
    started.resolve();
    await gate.promise;
    return bytes;
  });
  return { read, started: started.promise, release: () => gate.resolve() };
}

describe("render queue and cache reads", () => {
  let dir: string | undefined;
  async function service() {
    dir = await mkdtemp(join(tmpdir(), "media-thumbs-queue-"));
    const thumbnails = new MediaThumbnailService(dir);
    const get = (
      validator: string,
      read: () => Promise<Buffer | undefined>,
      signal?: AbortSignal,
    ) => thumbnails.get(validator, 360, "image/png", read, signal);
    return { dir, thumbnails, get };
  }
  /** Occupies both render slots until released. */
  async function busy(
    get: Awaited<ReturnType<typeof service>>["get"],
    bytes: Buffer,
  ) {
    const sources = [gatedSource(bytes), gatedSource(bytes)];
    const renders = sources.map(({ read }, i) => get(`busy-${i}`, read));
    await Promise.all(sources.map(({ started }) => started));
    return async () => {
      for (const { release } of sources) release();
      return Promise.all(renders);
    };
  }
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("renders surplus concurrent requests in arrival order, two at a time", async () => {
    const { get } = await service();
    const bytes = await png();
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    const thumbs = await Promise.all(
      [0, 1, 2, 3].map((i) =>
        get(`image-${i}`, async () => {
          order.push(i);
          peak = Math.max(peak, ++active);
          await new Promise((resolve) => setImmediate(resolve));
          active--;
          return bytes;
        }),
      ),
    );
    for (const thumb of thumbs)
      expect(await sharp(thumb!.bytes).metadata()).toMatchObject({
        format: "webp",
        width: 360,
      });
    expect(order).toEqual([0, 1, 2, 3]);
    expect(peak).toBeLessThanOrEqual(2);
  });

  it("drops an aborted waiter at once but keeps a render another caller wants", async () => {
    const { get, thumbnails } = await service();
    const bytes = await png();
    const release = await busy(get, bytes);
    const read = vi.fn(async () => bytes);
    const abandoned = new AbortController();
    const shared = new AbortController();
    const sharedRead = vi.fn(async () => bytes);
    const survivorRead = vi.fn(async () => bytes);
    const dropped = get("abandoned", read, abandoned.signal);
    const left = get("shared", sharedRead, shared.signal);
    const survivor = get("shared", survivorRead);
    await vi.waitFor(() => expect(queuedRenders(thumbnails)).toBe(2));

    abandoned.abort();
    shared.abort();
    // Both settle while the two render slots are still occupied.
    expect(await dropped).toBeUndefined();
    expect(await left).toBeUndefined();
    expect(queuedRenders(thumbnails)).toBe(1);
    expect(await get("late", read, abandoned.signal)).toBeUndefined();

    await release();
    expect(await survivor).toBeTruthy();
    expect(read).not.toHaveBeenCalled();
    // The departed caller may already have closed what its reader uses.
    expect(sharedRead).not.toHaveBeenCalled();
    expect(survivorRead).toHaveBeenCalledTimes(1);
  });

  it("skips sharp when the only caller aborts while its original is read", async () => {
    const { get, dir } = await service();
    const source = gatedSource(await png());
    const controller = new AbortController();
    const pending = get("image", source.read, controller.signal);
    await source.started;
    vi.mocked(sharp).mockClear();
    controller.abort();
    source.release();
    expect(await pending).toBeUndefined();
    expect(sharp).not.toHaveBeenCalled();
    expect(await readdir(join(dir, "cache", "media-thumbs"))).toEqual([]);
  });

  it("falls back only when the queue is full and recovers afterwards", async () => {
    const { get, thumbnails } = await service();
    const bytes = await png();
    const release = await busy(get, bytes);
    const queued = Array.from({ length: 16 }, (_, i) =>
      get(`queued-${i}`, async () => bytes),
    );
    await vi.waitFor(() => expect(queuedRenders(thumbnails)).toBe(16));
    const read = vi.fn(async () => bytes);
    expect(await get("surplus", read)).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    await release();
    for (const thumb of await Promise.all(queued)) expect(thumb).toBeTruthy();
    expect(await get("surplus", read)).toBeTruthy();
  });

  it("serves cache hits while a disk write is blocked", async () => {
    const { get, thumbnails } = await service();
    const bytes = await png();
    const first = await get("cached", async () => bytes);
    const writing = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const { writeFile: actualWrite } =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    vi.mocked(writeFile).mockImplementationOnce(async (...args) => {
      writing.resolve();
      await gate.promise;
      return actualWrite(...args);
    });
    const blocked = get("blocked", async () => bytes);
    await writing.promise;
    const unread = vi.fn(async () => bytes);
    expect(await get("cached", unread)).toEqual(first);
    expect(unread).not.toHaveBeenCalled();
    expect(await thumbnails.getCached("cached", 360, "image/png")).toEqual(
      first,
    );
    gate.resolve();
    expect(await blocked).toBeTruthy();
  });

  it("looks up finished thumbnails and refreshes their mtime at most hourly", async () => {
    const { get, dir } = await service();
    const thumb = await get("image", png);
    const path = join(
      dir,
      "cache",
      "media-thumbs",
      `${thumb!.etag.slice(1, -1)}.webp`,
    );
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await utimes(path, old, old);
    vi.mocked(utimes).mockClear();

    const reopened = new MediaThumbnailService(dir);
    const lookup = (validator: string, mimeType = "image/png") =>
      reopened.getCached(validator, 360, mimeType);
    expect(await lookup("missing")).toBeUndefined();
    expect(await lookup("image", "image/gif")).toBeUndefined();
    expect(utimes).not.toHaveBeenCalled();
    expect(await lookup("image")).toEqual(thumb);
    expect(await lookup("image")).toEqual(thumb);
    expect(utimes).toHaveBeenCalledTimes(1);
    expect((await stat(path)).mtimeMs).toBeGreaterThan(old.getTime());

    // A file removed behind the service's back is a miss, then renders again.
    await rm(path);
    expect(await lookup("image")).toBeUndefined();
    expect(await reopened.stats()).toEqual({
      thumbnailCount: 0,
      thumbnailBytes: 0,
    });
  });
});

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
