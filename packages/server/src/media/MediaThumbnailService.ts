import { randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { sha256 } from "./media-index-extraction.js";

const DEFAULT_CACHE_BYTES = 256 * 1024 * 1024;
const MAX_CACHE_ENTRIES = 8192;
const MAX_CONCURRENT_RENDERS = 2;

export const MEDIA_THUMB_CACHE_CONTROL = "private, max-age=86400";

export function galleryThumbnailWidth(value: string | undefined): number {
  const width = Number(value ?? "360");
  if (!Number.isFinite(width)) return 360;
  if (width <= 300) return 240;
  if (width <= 420) return 360;
  return 480;
}

export interface MediaThumbnail {
  bytes: Buffer;
  etag: string;
}

export class MediaThumbnailService {
  private readonly directory: string;
  private readonly entries = new Map<string, number>();
  private totalBytes = 0;
  private generation = 0;
  private ready?: Promise<void>;
  private disk: Promise<void> = Promise.resolve();
  private readonly rendering = new Map<
    string,
    Promise<MediaThumbnail | undefined>
  >();

  constructor(
    dataDir: string,
    private readonly maxBytes = DEFAULT_CACHE_BYTES,
  ) {
    this.directory = join(dataDir, "cache", "media-thumbs");
  }

  async get(
    validator: string,
    width: number,
    mimeType: string,
    readOriginal: () => Promise<Buffer | undefined>,
  ): Promise<MediaThumbnail | undefined> {
    if (mimeType === "image/svg+xml" || mimeType === "image/gif") return;
    const safeWidth = galleryThumbnailWidth(String(width));
    const key = sha256(JSON.stringify(["webp-v1", validator, safeWidth]));
    return this.getOrGenerate(key, safeWidth, readOriginal);
  }

  async getVideo(
    validator: string,
    width: number,
    extractFrame: () => Promise<Buffer | undefined>,
  ): Promise<MediaThumbnail | undefined> {
    const safeWidth = galleryThumbnailWidth(String(width));
    const key = sha256(JSON.stringify(["video-webp-v1", validator, safeWidth]));
    return this.getOrGenerate(key, safeWidth, extractFrame);
  }

  async stats(): Promise<{ thumbnailCount: number; thumbnailBytes: number }> {
    return this.onDisk(async () => {
      if (!this.ready) {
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
    this.rendering.clear();
    return this.onDisk(async () => {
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
      this.entries.clear();
      this.totalBytes = 0;
      this.ready = undefined;
      return { clearedThumbnails, freedBytes };
    });
  }

  private async getOrGenerate(
    key: string,
    safeWidth: number,
    readOriginal: () => Promise<Buffer | undefined>,
  ): Promise<MediaThumbnail | undefined> {
    const inFlight = this.rendering.get(key);
    if (inFlight) return inFlight;
    const cached = await this.onDisk(async () => {
      await this.initialize();
      if (!this.entries.has(key)) return undefined;
      const path = this.path(key);
      const bytes = await readFile(path).catch(() => undefined);
      this.forget(key);
      if (bytes) {
        this.remember(key, bytes.length);
        const now = new Date();
        await utimes(path, now, now).catch(() => undefined);
      }
      return bytes && { bytes, etag: `"${key}"` };
    }).catch(() => undefined);
    if (cached) return cached;

    // Recheck after the serialized disk lookup. Give surplus requests the
    // original image without queuing full-sized inputs for sharp.
    const queued = this.rendering.get(key);
    if (queued) return queued;
    if (this.rendering.size >= MAX_CONCURRENT_RENDERS) return;
    const generation = this.generation;
    const render = this.generate(
      key,
      safeWidth,
      readOriginal,
      generation,
    ).finally(() => {
      if (this.rendering.get(key) === render) this.rendering.delete(key);
    });
    this.rendering.set(key, render);
    return render;
  }

  private async generate(
    key: string,
    width: number,
    readOriginal: () => Promise<Buffer | undefined>,
    generation: number,
  ) {
    try {
      const original = await readOriginal();
      if (!original) return undefined;
      const { default: sharp } = await import("sharp");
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
      if (
        generation === this.generation &&
        bytes.length <= this.maxBytes &&
        this.maxBytes > 0
      ) {
        await this.onDisk(async () => {
          if (generation !== this.generation) return;
          await this.initialize();
          const temp = join(this.directory, `${randomUUID()}.part`);
          try {
            await this.evict(bytes.length);
            await writeFile(temp, bytes, { mode: 0o600, flag: "wx" });
            await rename(temp, this.path(key));
            this.forget(key);
            this.remember(key, bytes.length);
          } finally {
            await rm(temp, { force: true }).catch(() => undefined);
          }
        }).catch(() => undefined);
      }
      return { bytes, etag: `"${key}"` };
    } catch {
      return undefined;
    }
  }

  private onDisk<T>(action: () => Promise<T>): Promise<T> {
    const operation = this.disk.then(action);
    this.disk = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  }

  private initialize(): Promise<void> {
    this.ready ??= this.load().catch((error: unknown) => {
      this.ready = undefined;
      throw error;
    });
    return this.ready;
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
    for (const { key, size } of entries) this.remember(key, size);
    await this.evict();
  }

  private path(key: string): string {
    return join(this.directory, `${key}.webp`);
  }

  private remember(key: string, size: number): void {
    this.entries.set(key, size);
    this.totalBytes += size;
  }

  private forget(key: string): void {
    this.totalBytes -= this.entries.get(key) ?? 0;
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
