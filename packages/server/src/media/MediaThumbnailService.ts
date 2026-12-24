import { randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./media-index-extraction.js";

const DEFAULT_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8192;
const MAX_CONCURRENT_RENDERS = 2;
const MAX_QUEUED_RENDERS = 16;
const TOUCH_INTERVAL_MS = 60 * 60 * 1000;

export const MEDIA_THUMB_CACHE_CONTROL = "private, max-age=86400";

/** Limits how many sizes of one image the cache can hold. */
function thumbnailWidthBucket(width: number): number {
  if (!Number.isFinite(width)) return 360;
  if (width <= 300) return 240;
  if (width <= 420) return 360;
  if (width <= 600) return 480;
  return 720;
}

export interface MediaThumbnail {
  bytes: Buffer;
  etag: string;
}

type ReadOriginal = () => Promise<Buffer | undefined>;

interface CacheEntry {
  size: number;
  /** Last recency written to the file's mtime, which orders the LRU on reload. */
  touchedAt: number;
}

interface RenderCaller {
  readOriginal: ReadOriginal;
  signal?: AbortSignal;
  settle: (thumbnail: MediaThumbnail | undefined) => void;
}

interface RenderJob {
  key: string;
  width: number;
  /** Cache generation at admission; a later clear() keeps it from caching. */
  generation: number;
  running: boolean;
  callers: Set<RenderCaller>;
}

export function supportsThumbnail(mimeType: string): boolean {
  return mimeType !== "image/svg+xml" && mimeType !== "image/gif";
}

/** Resizing keeps one frame, so animated images are served unresized. */
function isAnimated(bytes: Buffer): boolean {
  if (bytes.toString("latin1", 8, 16) === "WEBPVP8X")
    return ((bytes[20] ?? 0) & 2) !== 0;
  return (
    bytes.toString("latin1", 1, 4) === "PNG" &&
    bytes.subarray(0, bytes.indexOf("IDAT")).includes("acTL")
  );
}

function thumbnailKey(version: string, validator: string, width: number) {
  return sha256(JSON.stringify([version, validator, width]));
}

function imageKey(validator: string, width: number) {
  // v1 flattened animated images, which v2 leaves to the original.
  return thumbnailKey("webp-v2", validator, thumbnailWidthBucket(width));
}

/** `YEP_MEDIA_THUMB_CACHE_MAX_BYTES` overrides the limit; zero stores nothing. */
export function createMediaThumbnailService(
  dataDir: string,
): MediaThumbnailService {
  const setting = process.env.YEP_MEDIA_THUMB_CACHE_MAX_BYTES;
  const maxBytes = setting?.length ? Number(setting) : Number.NaN;
  return new MediaThumbnailService(
    dataDir,
    Number.isSafeInteger(maxBytes) && maxBytes >= 0 ? maxBytes : undefined,
  );
}

export class MediaThumbnailService {
  private readonly directory: string;
  /** Least recently used first. */
  private readonly entries = new Map<string, CacheEntry>();
  private totalBytes = 0;
  private generation = 0;
  private loaded = false;
  /** Serializes initialization and mutations; cache hits read outside it. */
  private disk: Promise<void> = Promise.resolve();
  private activeRenders = 0;
  /** Running and queued renders of the current generation, joined by key. */
  private readonly jobs = new Map<string, RenderJob>();
  private readonly waiting = new Set<RenderJob>();

  constructor(
    dataDir: string,
    private readonly maxBytes = DEFAULT_CACHE_BYTES,
  ) {
    this.directory = join(dataDir, "cache", "media-thumbs");
  }

  /**
   * Returns undefined when the caller should use the original: unsupported
   * formats, failed renders, a full queue, or an aborted `signal`. A caller that
   * aborts after its render starts settles with that render, so resources
   * behind `readOriginal` stay valid until this resolves.
   */
  async get(
    validator: string,
    width: number,
    mimeType: string,
    readOriginal: ReadOriginal,
    signal?: AbortSignal,
  ): Promise<MediaThumbnail | undefined> {
    if (!supportsThumbnail(mimeType)) return;
    const safeWidth = thumbnailWidthBucket(width);
    const key = imageKey(validator, width);
    return this.getOrGenerate(key, safeWidth, readOriginal, signal);
  }

  /** Looks up a finished image thumbnail without needing its original. */
  getCached(
    validator: string,
    width: number,
  ): Promise<MediaThumbnail | undefined> {
    return this.readCached(imageKey(validator, width));
  }

  /** The ETag an image thumbnail has, whether or not it is cached. */
  etag(validator: string, width: number): string {
    return `"${imageKey(validator, width)}"`;
  }

  async getVideo(
    validator: string,
    width: number,
    extractFrame: ReadOriginal,
    signal?: AbortSignal,
  ): Promise<MediaThumbnail | undefined> {
    const safeWidth = thumbnailWidthBucket(width);
    const key = thumbnailKey("video-webp-v1", validator, safeWidth);
    return this.getOrGenerate(key, safeWidth, extractFrame, signal);
  }

  async stats(): Promise<{ thumbnailCount: number; thumbnailBytes: number }> {
    return this.onDisk(async () => {
      if (!this.loaded) {
        const exists = await readdir(this.directory).then(
          () => true,
          (error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return false;
            throw error;
          },
        );
        if (!exists) return { thumbnailCount: 0, thumbnailBytes: 0 };
      }
      await this.initialize();
      return {
        thumbnailCount: this.entries.size,
        thumbnailBytes: this.totalBytes,
      };
    });
  }

  async clear(): Promise<{ clearedThumbnails: number; freedBytes: number }> {
    this.generation++;
    // Older renders still answer their callers, but nothing new joins them.
    this.jobs.clear();
    // Lookups from here on wait behind the clear.
    this.loaded = false;
    return this.onDisk(async () => {
      this.loaded = false;
      this.entries.clear();
      this.totalBytes = 0;
      let clearedThumbnails = 0;
      let freedBytes = 0;
      const files = await readdir(this.directory, {
        withFileTypes: true,
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (files) {
        for (const file of files) {
          if (!file.isFile()) continue;
          const isThumb = /^[a-f\d]{64}\.webp$/.test(file.name);
          const isPart = !isThumb && /^[a-f\d-]{36}\.part$/.test(file.name);
          if (!isThumb && !isPart) continue;
          const filePath = join(this.directory, file.name);
          if (isThumb) {
            const info = await stat(filePath).catch(() => undefined);
            clearedThumbnails++;
            freedBytes += info?.size ?? 0;
          }
          await rm(filePath, { force: true }).catch(() => undefined);
        }
      }
      return { clearedThumbnails, freedBytes };
    });
  }

  private async getOrGenerate(
    key: string,
    width: number,
    readOriginal: ReadOriginal,
    signal?: AbortSignal,
  ): Promise<MediaThumbnail | undefined> {
    if (signal?.aborted) return;
    if (!this.jobs.has(key)) {
      const cached = await this.readCached(key);
      if (cached) return cached;
      if (signal?.aborted) return;
    }
    // Another caller may have registered this key during the disk lookup.
    const existing = this.jobs.get(key);
    if (existing) return this.join(existing, readOriginal, signal);

    const canStart = this.activeRenders < MAX_CONCURRENT_RENDERS;
    if (!canStart && this.waiting.size >= MAX_QUEUED_RENDERS) return;
    const job: RenderJob = {
      key,
      width,
      generation: this.generation,
      running: false,
      callers: new Set(),
    };
    this.jobs.set(key, job);
    const result = this.join(job, readOriginal, signal);
    if (canStart) void this.run(job);
    else this.waiting.add(job);
    return result;
  }

  private async readCached(key: string): Promise<MediaThumbnail | undefined> {
    const generation = this.generation;
    if (!this.loaded) {
      try {
        await this.onDisk(() => this.initialize());
      } catch {
        return;
      }
    }
    const entry = this.entries.get(key);
    if (!entry) return;
    const isCurrent = () =>
      generation === this.generation && this.entries.get(key) === entry;
    const bytes = await this.readEntry(key, entry, isCurrent).catch(
      () => undefined,
    );
    // Clearing, eviction or a rewrite during the read makes this a miss.
    if (!isCurrent()) return;
    this.entries.delete(key);
    if (!bytes) {
      this.totalBytes -= entry.size;
      return;
    }
    this.entries.set(key, entry);
    return { bytes, etag: `"${key}"` };
  }

  private async readEntry(
    key: string,
    entry: CacheEntry,
    isCurrent: () => boolean,
  ): Promise<Buffer> {
    const touchDue = () => Date.now() - entry.touchedAt > TOUCH_INTERVAL_MS;
    // Windows needs a writable handle to change timestamps.
    const handle = await open(this.path(key), touchDue() ? "r+" : "r");
    try {
      const bytes = await handle.readFile();
      if (touchDue() && isCurrent()) {
        const now = new Date();
        entry.touchedAt = now.getTime();
        // Through the handle, this cannot touch a file that replaced this one.
        await handle.utimes(now, now).catch(() => undefined);
      }
      return bytes;
    } finally {
      await handle.close();
    }
  }

  private join(
    job: RenderJob,
    readOriginal: ReadOriginal,
    signal?: AbortSignal,
  ): Promise<MediaThumbnail | undefined> {
    return new Promise((resolve) => {
      const leaveQueue = () => {
        if (job.running) return;
        job.callers.delete(caller);
        if (!job.callers.size) {
          this.waiting.delete(job);
          this.detach(job);
        }
        resolve(undefined);
      };
      const caller: RenderCaller = {
        readOriginal,
        signal,
        settle: (thumbnail) => {
          signal?.removeEventListener("abort", leaveQueue);
          resolve(thumbnail);
        },
      };
      job.callers.add(caller);
      signal?.addEventListener("abort", leaveQueue, { once: true });
    });
  }

  /** Detaches the job once every caller has aborted, so none can join it. */
  private abandoned(job: RenderJob): boolean {
    for (const { signal } of job.callers) if (!signal?.aborted) return false;
    this.detach(job);
    return true;
  }

  private detach(job: RenderJob): void {
    if (this.jobs.get(job.key) === job) this.jobs.delete(job.key);
  }

  private async run(job: RenderJob): Promise<void> {
    job.running = true;
    this.activeRenders++;
    let thumbnail: MediaThumbnail | undefined;
    try {
      const original = await this.readOriginal(job);
      if (original) thumbnail = await this.render(job, original);
    } catch {
      // Callers fall back to the original.
    } finally {
      this.activeRenders--;
      this.detach(job);
      for (const caller of job.callers) caller.settle(thumbnail);
      const next = this.waiting.values().next().value;
      if (next) {
        this.waiting.delete(next);
        void this.run(next);
      }
    }
  }

  private async readOriginal(job: RenderJob): Promise<Buffer | undefined> {
    for (const { readOriginal, signal } of job.callers) {
      if (signal?.aborted) continue;
      const original = await readOriginal().catch(() => undefined);
      // An abort can cancel the read. Another caller then reads for itself.
      if (original || !signal?.aborted) return original;
    }
    return undefined;
  }

  private async render(
    job: RenderJob,
    original: Buffer,
  ): Promise<MediaThumbnail | undefined> {
    const { key, width, generation } = job;
    const { default: sharp } = await import("sharp");
    if (this.abandoned(job) || isAnimated(original)) return;
    const bytes = await sharp(original, { limitInputPixels: 32_000_000 })
      .rotate()
      .resize({
        width,
        height: width * 2,
        fit: "inside",
        withoutEnlargement: true,
      })
      .webp({ quality: 80 })
      .toBuffer();
    if (bytes.length <= this.maxBytes && this.maxBytes > 0) {
      await this.onDisk(async () => {
        if (generation !== this.generation || this.abandoned(job)) return;
        await this.initialize();
        const temp = join(this.directory, `${randomUUID()}.part`);
        try {
          await this.evict(bytes.length);
          await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
          await rename(temp, this.path(key));
          this.forget(key);
          this.remember(key, bytes.length, Date.now());
        } finally {
          await rm(temp, { force: true }).catch(() => undefined);
        }
      }).catch(() => undefined);
    }
    return { bytes, etag: `"${key}"` };
  }

  private onDisk<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.disk.then(action);
    this.disk = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  /** Call only from an `onDisk` action, so loads never overlap. */
  private async initialize(): Promise<void> {
    if (this.loaded) return;
    await this.load();
    this.loaded = true;
  }

  private async load(): Promise<void> {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const entries: { key: string; size: number; mtime: number }[] = [];
    for (const file of await readdir(this.directory, { withFileTypes: true })) {
      if (!file.isFile()) continue;
      if (/^[a-f\d-]{36}\.part$/.test(file.name)) {
        const path = join(this.directory, file.name);
        const stats = await stat(path).catch(() => undefined);
        if (stats && Date.now() - stats.mtimeMs > 60 * 60 * 1000)
          await rm(path, { force: true });
        continue;
      }
      if (!/^[a-f\d]{64}\.webp$/.test(file.name)) continue;
      const key = file.name.slice(0, -5);
      const stats = await stat(this.path(key)).catch(() => undefined);
      if (stats) entries.push({ key, size: stats.size, mtime: stats.mtimeMs });
    }
    entries.sort((a, b) => a.mtime - b.mtime);
    this.entries.clear();
    this.totalBytes = 0;
    for (const { key, size, mtime } of entries) this.remember(key, size, mtime);
    await this.evict();
  }

  private path(key: string): string {
    return join(this.directory, `${key}.webp`);
  }

  private remember(key: string, size: number, touchedAt: number): void {
    this.entries.set(key, { size, touchedAt });
    this.totalBytes += size;
  }

  private forget(key: string): void {
    this.totalBytes -= this.entries.get(key)?.size ?? 0;
    this.entries.delete(key);
  }

  private async evict(incomingBytes = 0): Promise<void> {
    for (const key of this.entries.keys()) {
      if (
        this.totalBytes + incomingBytes <= this.maxBytes &&
        this.entries.size + Number(incomingBytes > 0) <= MAX_CACHE_ENTRIES
      )
        return;
      await rm(this.path(key), { force: true });
      this.forget(key);
    }
  }
}
