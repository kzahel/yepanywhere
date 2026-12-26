import { realpath } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { fromUrlProjectId, type UrlProjectId } from "@yep-anywhere/shared";
import type { Context } from "hono";
import { principalFor } from "../auth/limitedLaunchPolicy.js";
import { isLimitedRequest } from "../auth/principal.js";
import type { MediaIndexItem } from "../media/MediaIndexStore.js";
import {
  type LocatedMedia,
  readLocatedMedia,
  sha256,
} from "../media/media-index-extraction.js";
import {
  MEDIA_THUMB_CACHE_CONTROL,
  type MediaThumbnail,
  type MediaThumbnailService,
  supportsThumbnail,
} from "../media/MediaThumbnailService.js";
import {
  fileThumbnailValidator,
  handleThumbnailValidator,
  MAX_THUMB_INPUT_BYTES,
  thumbnailResponse,
} from "../media/serveImageThumbnail.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { ProjectScanner } from "../projects/scanner.js";
import {
  canonicalizeManagedAttachmentPath,
  resolveAttachmentFile,
  sessionAttachmentDirectories,
  sessionAttachmentFolders,
} from "../uploads/attachmentAccess.js";
import {
  createLocalResourcePathPolicy,
  LOCAL_MEDIA_CONTENT_TYPES,
} from "./local-resource-policy.js";
import {
  createMutableFileCacheMetadata,
  createMutableFileResponse,
  createNotModifiedResponse,
  isMutableFileNotModified,
  mutableFileCacheHeaders,
  openMutableFileSnapshot,
  type MutableFileSnapshot,
} from "./mutable-file-cache.js";
import type { SessionLaunchFolderSource } from "../supervisor/session-launch-folder.js";
import type { SessionPathScopeResolver } from "./session-path-scope.js";
import { createUntrustedFileResponseHeaders } from "./untrusted-file-response.js";
import { findSessionToolResultMedia } from "../media/session-tool-result-media.js";

export interface MediaGalleryContentDeps {
  thumbnails: MediaThumbnailService;
  media: ToolResultMediaStore;
  scope: SessionPathScopeResolver;
  scanner: Pick<ProjectScanner, "listProjects">;
  storagePolicy: ProjectStoragePolicy;
  metadata?: SessionLaunchFolderSource;
  videoThumbnailsEnabled?: () => boolean;
  extractVideoFrame?: (filePath: string) => Promise<Buffer | undefined>;
}

interface GalleryOriginal {
  mimeType: string;
  bytes?: Buffer;
  file?: MutableFileSnapshot;
  path?: string;
  /** Reads and decodes transcript media once, when its bytes are needed. */
  readInline?: () => Promise<LocatedMedia | undefined>;
  validator: string;
}

async function openOriginal(
  path: string,
  mimeType: string,
): Promise<GalleryOriginal | undefined> {
  const file = await openMutableFileSnapshot(path).catch(() => null);
  if (!file) return;
  return {
    file,
    path,
    mimeType,
    validator: fileThumbnailValidator(path, file.stats),
  };
}

function openLocalMedia(
  path: string,
): Promise<GalleryOriginal | undefined> | undefined {
  const mimeType = LOCAL_MEDIA_CONTENT_TYPES[extname(path).toLowerCase()];
  if (mimeType?.startsWith("image/") || mimeType?.startsWith("video/"))
    return openOriginal(path, mimeType);
  return undefined;
}

async function openAttachment(
  path: string,
  item: MediaIndexItem,
  projectPath: string,
  { storagePolicy, metadata }: MediaGalleryContentDeps,
): Promise<GalleryOriginal | undefined> {
  const filename = basename(path);
  if (!/^[0-9a-f-]{36}_/i.test(filename)) return;
  for (const location of sessionAttachmentFolders(
    metadata,
    item.sessionId,
    item.projectId as UrlProjectId,
    projectPath,
  ).flatMap((folder) =>
    sessionAttachmentDirectories(
      storagePolicy,
      folder,
      item.projectId,
      item.sessionId,
    ),
  )) {
    if (resolve(location.directory, filename) !== path) continue;
    const physicalPath = await resolveAttachmentFile(location, filename);
    if (physicalPath) return openLocalMedia(physicalPath);
  }
  return undefined;
}

function handleValidator(item: MediaIndexItem): string | undefined {
  return item.mediaId
    ? handleThumbnailValidator(item.projectId, item.sessionId, item.mediaId)
    : undefined;
}

/**
 * Finds a thumbnail whose validator is known without reading the original. One
 * known by its handle may show a file, which a limited user must be able to
 * read, so theirs waits for that check.
 */
async function cachedThumbnail(
  c: Context,
  item: MediaIndexItem,
  width: number,
  thumbnails: MediaThumbnailService,
): Promise<MediaThumbnail | undefined> {
  for (const validator of [
    isLimitedRequest(c) ? undefined : handleValidator(item),
    item.sourceLocator?.inline?.contentHash,
  ]) {
    const cached = validator && (await thumbnails.getCached(validator, width));
    if (cached) return cached;
  }
  return undefined;
}

async function resolveOriginal(
  c: Context,
  item: MediaIndexItem,
  deps: MediaGalleryContentDeps,
): Promise<GalleryOriginal | undefined> {
  const projectId = item.projectId as UrlProjectId;
  const projectPath = fromUrlProjectId(projectId);
  const validator = handleValidator(item);
  if (item.mediaId && validator) {
    const media = await findSessionToolResultMedia(
      deps.media,
      deps.metadata,
      {
        projectPath,
        projectId,
        sessionId: item.sessionId,
        mediaId: item.mediaId,
      },
      principalFor(c),
    );
    if (media?.bytes)
      return {
        bytes: media.bytes,
        mimeType: media.mimeType,
        validator,
      };
    if (media?.path) {
      const opened = await openOriginal(media.path, media.mimeType);
      if (opened) return { ...opened, validator };
    }
  }
  const { sourceLocator } = item;
  if (sourceLocator?.inline) {
    let decoded: Promise<LocatedMedia | undefined> | undefined;
    // A locator names the bytes the provider saw. Do not substitute a mutable
    // path after a rewrite or disappearance.
    return {
      mimeType: item.mimeType,
      validator: sourceLocator.inline.contentHash,
      readInline: () =>
        (decoded ??= readLocatedMedia(sourceLocator, c.req.raw.signal).catch(
          () => undefined,
        )),
    };
  }
  if (!item.filePath) return;
  if (item.sourceKind === "attachment") {
    const attachment = await openAttachment(
      item.filePath,
      item,
      projectPath,
      deps,
    );
    if (attachment) return attachment;
  }
  // Managed attachments require an exact session-owned path even if the
  // operator allow-set covers the app-data directory.
  if (
    canonicalizeManagedAttachmentPath(item.filePath, deps.storagePolicy.dataDir)
  )
    return;
  const scoped = await deps.scope(c, item.filePath, item.sessionId, projectId);
  if ("status" in scoped) return;
  const policy = createLocalResourcePathPolicy({
    ...scoped,
    scanner: deps.scanner,
  });
  const result = await policy.resolveAllowedFilePath(scoped.hostPath);
  if (result.ok) {
    const physicalDataDir = await realpath(deps.storagePolicy.dataDir).catch(
      () => deps.storagePolicy.dataDir,
    );
    if (
      !canonicalizeManagedAttachmentPath(
        result.file.resolvedPath,
        physicalDataDir,
      )
    )
      return openLocalMedia(result.file.resolvedPath);
  }
  return undefined;
}

function responseMetadata(etag: string) {
  return { etag, lastModified: "", modifiedAtSeconds: Number.NaN };
}

export async function serveMediaGalleryItem(
  c: Context,
  item: MediaIndexItem,
  thumbnail: boolean,
  deps: MediaGalleryContentDeps,
): Promise<Response> {
  const allowVideoThumb = deps.videoThumbnailsEnabled?.() === true;
  if (thumbnail && item.mediaKind === "video" && !allowVideoThumb)
    return c.body(null, 204);
  const width = Number(c.req.query("w") ?? 360);
  const { signal } = c.req.raw;
  if (thumbnail && item.mediaKind === "image") {
    const cached = await cachedThumbnail(c, item, width, deps.thumbnails);
    if (cached) return thumbnailResponse(c, cached);
  }
  const original = await resolveOriginal(c, item, deps);
  if (!original) return c.json({ error: "Media not found" }, 404);
  const { file, path, readInline, validator } = original;
  let { bytes, mimeType } = original;
  let ownsFile = !!file;
  try {
    const isVideo = item.mediaKind === "video" || mimeType.startsWith("video/");
    if (thumbnail && isVideo) {
      if (!allowVideoThumb || !path || !deps.extractVideoFrame)
        return c.body(null, 204);
      const generated = await deps.thumbnails.getVideo(
        validator,
        width,
        () => deps.extractVideoFrame!(path),
        signal,
      );
      // Never serve raw video bytes from the thumbnail endpoint.
      return generated ? thumbnailResponse(c, generated) : c.body(null, 204);
    }
    if (thumbnail) {
      const generated = await deps.thumbnails.get(
        validator,
        width,
        mimeType,
        async () => {
          if (readInline) {
            const decoded = await readInline();
            return decoded && supportsThumbnail(decoded.mimeType)
              ? decoded.bytes
              : undefined;
          }
          if (bytes) return bytes;
          if (file && file.stats.size <= MAX_THUMB_INPUT_BYTES)
            return file.handle.readFile();
          return undefined;
        },
        signal,
      );
      if (generated) return thumbnailResponse(c, generated);
      if (signal.aborted) return new Response(null, { status: 499 });
    }
    if (readInline) {
      const decoded = await readInline();
      if (!decoded) return c.json({ error: "Media not found" }, 404);
      ({ bytes, mimeType } = decoded);
    }
    const metadata =
      file && !thumbnail
        ? createMutableFileCacheMetadata(file.stats)
        : responseMetadata(
            `W/"${sha256(JSON.stringify(["original", validator]))}"`,
          );
    const headers = createUntrustedFileResponseHeaders({
      contentType: mimeType,
      filePath: path ?? item.label,
      baseHeaders: {
        ...mutableFileCacheHeaders(metadata),
        ...(thumbnail ? { "Cache-Control": MEDIA_THUMB_CACHE_CONTROL } : {}),
        "Content-Length": String(bytes?.length ?? file?.stats.size ?? 0),
      },
    });
    if (!metadata.lastModified) headers.delete("Last-Modified");
    if (bytes) {
      if (isMutableFileNotModified(c.req.raw.headers, metadata))
        return createNotModifiedResponse(headers);
      return new Response(new Uint8Array(bytes), { headers });
    }
    if (file) {
      ownsFile = false;
      return createMutableFileResponse(
        c.req.raw.headers,
        file,
        metadata,
        headers,
      );
    }
    return c.json({ error: "Media not found" }, 404);
  } finally {
    if (ownsFile) await file?.handle.close();
  }
}
