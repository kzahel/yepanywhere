import { readFile, realpath } from "node:fs/promises";
import type { Context } from "hono";
import {
  createMutableFileCacheMetadata,
  createNotModifiedResponse,
  isMutableFileNotModified,
  type MutableFileSnapshot,
  openMutableFileSnapshot,
} from "../routes/mutable-file-cache.js";
import { createUntrustedFileResponseHeaders } from "../routes/untrusted-file-response.js";
import {
  MEDIA_THUMB_CACHE_CONTROL,
  type MediaThumbnail,
  type MediaThumbnailService,
  supportsThumbnail,
} from "./MediaThumbnailService.js";
import type { ToolResultMediaFile } from "./ToolResultMediaStore.js";

export const MAX_THUMB_INPUT_BYTES = 24 * 1024 * 1024;

interface ThumbnailSource {
  /** Identifies the original's bytes; equal validators share one thumbnail. */
  validator: string;
  mimeType: string;
  byteLength: number;
  readOriginal: () => Promise<Buffer | undefined>;
  cacheControl?: string;
}

/** The `?w=` pixels a client asks for, or undefined when it wants the original. */
function requestedWidth(c: Context): number | undefined {
  const width = c.req.query("w");
  return width && /^[1-9]\d{0,4}$/.test(width) ? Number(width) : undefined;
}

export function fileThumbnailValidator(
  physicalPath: string,
  stats: MutableFileSnapshot["stats"],
): string {
  return JSON.stringify([
    physicalPath,
    createMutableFileCacheMetadata(stats).etag,
  ]);
}

/**
 * Tool-result handles name immutable bytes. The store checks which session owns
 * a handle, so the key carries that session for lookups that skip the store.
 */
export function handleThumbnailValidator(
  projectId: string,
  sessionId: string,
  mediaId: string,
): string {
  return JSON.stringify(["handle", projectId, sessionId, mediaId]);
}

function thumbnailHeaders(etag: string, cacheControl: string): Headers {
  return createUntrustedFileResponseHeaders({
    contentType: "image/webp",
    filePath: "thumbnail.webp",
    baseHeaders: {
      "Cache-Control": cacheControl,
      ETag: etag,
      // Lets clients tell a resized thumbnail from a fallback original.
      "X-Yep-Thumbnail": "1",
    },
  });
}

function notModifiedResponse(
  c: Context,
  etag: string,
  cacheControl: string,
): Response | undefined {
  const metadata = { etag, lastModified: "", modifiedAtSeconds: Number.NaN };
  if (isMutableFileNotModified(c.req.raw.headers, metadata))
    return createNotModifiedResponse(thumbnailHeaders(etag, cacheControl));
}

export function thumbnailResponse(
  c: Context,
  { bytes, etag }: MediaThumbnail,
  cacheControl = MEDIA_THUMB_CACHE_CONTROL,
): Response {
  const current = notModifiedResponse(c, etag, cacheControl);
  if (current) return current;
  const headers = thumbnailHeaders(etag, cacheControl);
  headers.set("Content-Length", String(bytes.length));
  return new Response(new Uint8Array(bytes), { headers });
}

/**
 * Answers an image request's `?w=` with a WebP thumbnail. Returns undefined
 * when the route should serve the original: no valid width, a format that is
 * not resized, an oversized or unreadable image, or a full render queue. Call
 * it only after the route has authorized the original.
 */
export async function serveImageThumbnail(
  c: Context,
  thumbnails: MediaThumbnailService | undefined,
  source: ThumbnailSource,
): Promise<Response | undefined> {
  const width = requestedWidth(c);
  const {
    validator,
    mimeType,
    cacheControl = MEDIA_THUMB_CACHE_CONTROL,
  } = source;
  if (
    !thumbnails ||
    width === undefined ||
    !mimeType.startsWith("image/") ||
    !supportsThumbnail(mimeType) ||
    source.byteLength > MAX_THUMB_INPUT_BYTES
  )
    return;
  // The validator settles this even after the server evicted the thumbnail.
  const current = notModifiedResponse(
    c,
    thumbnails.etag(validator, width),
    cacheControl,
  );
  if (current) return current;
  const { signal } = c.req.raw;
  const thumbnail = await thumbnails.get(
    validator,
    width,
    mimeType,
    source.readOriginal,
    signal,
  );
  if (thumbnail) return thumbnailResponse(c, thumbnail, cacheControl);
  if (signal.aborted) return new Response(null, { status: 499 });
}

/** `serveImageThumbnail` for a file on disk, keyed by its path and stat. */
export async function serveFileThumbnail(
  c: Context,
  thumbnails: MediaThumbnailService | undefined,
  file: { path: string; mimeType: string; cacheControl?: string },
): Promise<Response | undefined> {
  const { path, mimeType, cacheControl } = file;
  if (!thumbnails || requestedWidth(c) === undefined) return;
  if (!mimeType.startsWith("image/") || !supportsThumbnail(mimeType)) return;
  // The route reports an unreadable file when it serves the original.
  const snapshot = await openMutableFileSnapshot(path).catch(() => null);
  if (!snapshot) return;
  const { handle, stats } = snapshot;
  try {
    return await serveImageThumbnail(c, thumbnails, {
      validator: fileThumbnailValidator(await realpath(path), stats),
      mimeType,
      byteLength: stats.size,
      cacheControl,
      readOriginal: () => handle.readFile(),
    });
  } finally {
    await handle.close();
  }
}

/** Answers a tool-result `?w=` from the cache, without reading the store. */
export async function serveCachedHandleThumbnail(
  c: Context,
  thumbnails: MediaThumbnailService | undefined,
  validator: string,
): Promise<Response | undefined> {
  const width = requestedWidth(c);
  if (!thumbnails || width === undefined) return;
  const cached = await thumbnails.getCached(validator, width);
  if (cached) return thumbnailResponse(c, cached);
}

export function serveHandleThumbnail(
  c: Context,
  thumbnails: MediaThumbnailService | undefined,
  validator: string,
  media: ToolResultMediaFile,
): Promise<Response | undefined> {
  const { bytes, path, mimeType, byteLength } = media;
  return serveImageThumbnail(c, thumbnails, {
    validator,
    mimeType,
    byteLength,
    readOriginal: async () => bytes ?? (path ? readFile(path) : undefined),
  });
}
