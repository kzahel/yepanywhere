import { realpath } from "node:fs/promises";
import { basename, extname, join, relative, resolve } from "node:path";
import { fromUrlProjectId, type UrlProjectId } from "@yep-anywhere/shared";
import type { Context } from "hono";
import type { MediaIndexItem } from "../media/MediaIndexStore.js";
import { readLocatedMedia, sha256 } from "../media/media-index-extraction.js";
import {
  galleryThumbnailWidth,
  MEDIA_THUMB_CACHE_CONTROL,
  type MediaThumbnailService,
} from "../media/MediaThumbnailService.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { ProjectScanner } from "../projects/scanner.js";
import {
  getLegacyProjectAttachmentDir,
  isSafeUploadPathSegment,
  resolveUploadStoragePath,
} from "../uploads/manager.js";
import { canonicalizeManagedAttachmentPath } from "../uploads/attachmentAccess.js";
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
import type { SessionPathScopeResolver } from "./session-path-scope.js";
import { createUntrustedFileResponseHeaders } from "./untrusted-file-response.js";

const MAX_THUMB_INPUT_BYTES = 24 * 1024 * 1024;

export interface MediaGalleryContentDeps {
  thumbnails: MediaThumbnailService;
  media: ToolResultMediaStore;
  scope: SessionPathScopeResolver;
  scanner: Pick<ProjectScanner, "listProjects">;
  storagePolicy: ProjectStoragePolicy;
  videoThumbnailsEnabled?: () => boolean;
  extractVideoFrame?: (filePath: string) => Promise<Buffer | undefined>;
}

interface GalleryOriginal {
  mimeType: string;
  bytes?: Buffer;
  file?: MutableFileSnapshot;
  path?: string;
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
    validator: JSON.stringify([
      path,
      createMutableFileCacheMetadata(file.stats).etag,
    ]),
  };
}

function openLocalMedia(
  path: string,
): Promise<GalleryOriginal | undefined> | undefined {
  const mimeType = LOCAL_MEDIA_CONTENT_TYPES[extname(path).toLowerCase()];
  if (mimeType?.startsWith("image/") || mimeType?.startsWith("video/"))
    return openOriginal(path, mimeType);
}

async function openAttachment(
  path: string,
  item: MediaIndexItem,
  projectPath: string,
  storagePolicy: ProjectStoragePolicy,
): Promise<GalleryOriginal | undefined> {
  const filename = basename(path);
  if (
    !/^[0-9a-f-]{36}_/i.test(filename) ||
    !isSafeUploadPathSegment(item.sessionId)
  )
    return;
  const appData = storagePolicy.dataDir;
  const appDataAttachmentRoot = storagePolicy.appDataRoot(projectPath);
  const roots = [
    ...storagePolicy
      .readPaths(projectPath, "attachments", item.sessionId)
      .map((root) => ({
        root,
        anchor: root.startsWith(appDataAttachmentRoot) ? appData : projectPath,
      })),
    {
      root: getLegacyProjectAttachmentDir(projectPath, item.sessionId),
      anchor: projectPath,
    },
    {
      root: resolveUploadStoragePath(
        join(appData, "uploads"),
        item.projectId,
        item.sessionId,
      ),
      anchor: appData,
    },
  ];
  for (const { root, anchor } of roots) {
    if (!root || resolve(root, filename) !== path) continue;
    const [physicalPath, physicalAnchor] = await Promise.all([
      realpath(path).catch(() => undefined),
      realpath(anchor).catch(() => undefined),
    ]);
    if (
      physicalPath &&
      physicalAnchor &&
      physicalPath === join(physicalAnchor, relative(anchor, path))
    )
      return openLocalMedia(physicalPath);
  }
}

async function resolveOriginal(
  c: Context,
  item: MediaIndexItem,
  deps: MediaGalleryContentDeps,
): Promise<GalleryOriginal | undefined> {
  const projectId = item.projectId as UrlProjectId;
  const projectPath = fromUrlProjectId(projectId);
  if (item.mediaId) {
    const media = await deps.media.getMediaFile(
      projectPath,
      projectId,
      item.sessionId,
      item.mediaId,
    );
    if (media?.bytes)
      return {
        bytes: media.bytes,
        mimeType: media.mimeType,
        validator: item.mediaId,
      };
    if (media?.path) {
      const opened = await openOriginal(media.path, media.mimeType);
      if (opened) return opened;
    }
  }
  if (item.sourceLocator?.inline) {
    const decoded = await readLocatedMedia(
      item.sourceLocator,
      c.req.raw.signal,
    ).catch(() => undefined);
    if (decoded)
      return {
        bytes: decoded.bytes,
        mimeType: decoded.mimeType,
        validator: decoded.contentHash,
      };
    // A locator names the bytes the provider saw. Do not substitute a mutable
    // path after a rewrite or disappearance.
    return;
  }
  if (!item.filePath) return;
  if (item.sourceKind === "attachment") {
    const attachment = await openAttachment(
      item.filePath,
      item,
      projectPath,
      deps.storagePolicy,
    );
    if (attachment) return attachment;
  }
  // Managed attachments require an exact session-owned path even if the
  // operator allow-set covers the app-data directory.
  if (
    canonicalizeManagedAttachmentPath(item.filePath, deps.storagePolicy.dataDir)
  )
    return;
  const scoped = deps.scope(c, item.filePath, item.sessionId, projectId);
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
  const original = await resolveOriginal(c, item, deps);
  if (!original) return c.json({ error: "Media not found" }, 404);
  const { file, mimeType, path, validator } = original;
  let ownsFile = !!file;
  try {
    const isVideo = item.mediaKind === "video" || mimeType.startsWith("video/");
    if (thumbnail && isVideo) {
      if (!allowVideoThumb || !path || !deps.extractVideoFrame)
        return c.body(null, 204);
      const generated = await deps.thumbnails.getVideo(
        validator,
        galleryThumbnailWidth(c.req.query("w")),
        () => deps.extractVideoFrame!(path),
      );
      // Never serve raw video bytes from the thumbnail endpoint.
      if (!generated) return c.body(null, 204);
      const metadata = responseMetadata(generated.etag);
      const headers = createUntrustedFileResponseHeaders({
        contentType: "image/webp",
        filePath: "thumbnail.webp",
        baseHeaders: {
          ...mutableFileCacheHeaders(metadata),
          "Cache-Control": MEDIA_THUMB_CACHE_CONTROL,
          "Content-Length": String(generated.bytes.length),
        },
      });
      headers.delete("Last-Modified");
      if (isMutableFileNotModified(c.req.raw.headers, metadata))
        return createNotModifiedResponse(headers);
      return new Response(new Uint8Array(generated.bytes), { headers });
    }
    const generated = thumbnail
      ? await deps.thumbnails.get(
          validator,
          galleryThumbnailWidth(c.req.query("w")),
          mimeType,
          async () =>
            original.bytes ??
            (file && file.stats.size <= MAX_THUMB_INPUT_BYTES
              ? file.handle.readFile()
              : undefined),
        )
      : undefined;
    const bytes = generated?.bytes ?? original.bytes;
    const metadata = generated
      ? responseMetadata(generated.etag)
      : file && !thumbnail
        ? createMutableFileCacheMetadata(file.stats)
        : responseMetadata(
            `W/"${sha256(JSON.stringify(["original", validator]))}"`,
          );
    const headers = createUntrustedFileResponseHeaders({
      contentType: generated ? "image/webp" : mimeType,
      filePath: generated ? "thumbnail.webp" : (path ?? item.label),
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
