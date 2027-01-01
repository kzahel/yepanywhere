import type { LocalResourceMediaType } from "@yep-anywhere/shared";
import type { LocalFileScope } from "../hooks/useLocalFileScope";
import { fetchMediaBlob } from "./fetchMediaBlob";
import type { MediaDownloadProgress } from "./mediaDownloadProgress";
import { getSourceRuntimeRegistry } from "./sourceRuntime";
import { canStreamViewerMedia } from "./streamedMedia";
import type { SourceTransport } from "./transport";

export type MediaProgressListener = (progress: MediaDownloadProgress) => void;

/** A video or audio element's `src`, good until released. */
export interface MediaPlayerUrl {
  url: string;
  release: () => void;
}

export interface LocalMediaSource {
  buildApiPath?: (path: string) => string | null;
  fetchBlob?: (
    path: string,
    apiPath: string,
    purpose: "inline" | "modal",
    signal?: AbortSignal,
    onProgress?: MediaProgressListener,
  ) => Promise<Blob>;
  /** A URL the browser can read the file from itself, where there is one. */
  directUrl?: (path: string, download: boolean) => string | null;
  /** Opens a player's URL without waiting for the whole file, if it can. */
  openPlayer?: (path: string, signal: AbortSignal) => Promise<MediaPlayerUrl>;
  /** The file as a response to save while it arrives. */
  openDownload?: (path: string) => Promise<Response>;
  /** `mediaThumbCache` id, for a source whose thumbnails have their own route. */
  thumbnailId?: string;
}

export function localFileDoor(
  kind: "local-image" | "local-file",
  scope: LocalFileScope | undefined,
): string {
  return scope
    ? `/api/sessions/${encodeURIComponent(scope.sessionId)}/${kind}`
    : `/api/${kind}`;
}

function localMediaApiPath(path: string, scope?: LocalFileScope): string {
  return `${localFileDoor("local-image", scope)}?path=${encodeURIComponent(path)}`;
}

export function isLocalMediaType(
  value: string | null,
): value is LocalResourceMediaType {
  return value === "image" || value === "video" || value === "audio";
}

export function buildMediaApiPath(
  path: string,
  mediaSource?: LocalMediaSource,
  scope?: LocalFileScope,
): string | null {
  return mediaSource?.buildApiPath?.(path) ?? localMediaApiPath(path, scope);
}

/**
 * The route whose `?w=` thumbnail can stand in for an inline preview. Null for
 * players, and when a media source supplies the bytes itself.
 */
export function thumbnailApiPath(
  path: string,
  mediaSource: LocalMediaSource | undefined,
  scope: LocalFileScope | undefined,
  mediaType: LocalResourceMediaType = "image",
): string | null {
  return mediaType !== "image" || mediaSource?.fetchBlob
    ? null
    : buildMediaApiPath(path, mediaSource, scope);
}

/** The id a viewer looks up to show a cached thumbnail while it loads. */
export function cachedThumbnailId(
  path: string,
  mediaSource: LocalMediaSource | undefined,
  scope: LocalFileScope | undefined,
): string | null {
  if (mediaSource?.thumbnailId) return mediaSource.thumbnailId;
  // Without its own route, a source's bytes need not match those at `path`.
  if (mediaSource?.fetchBlob && !mediaSource.buildApiPath) return null;
  return buildMediaApiPath(path, mediaSource, scope);
}

/**
 * The server URL a direct transport, or a media source with its own, can hand
 * a video or audio element, which streams and range-seeks it instead of
 * holding the whole file in a Blob. Null over relay, for images (SVG sizing
 * and image actions read their bytes), and when a media source can only supply
 * the bytes itself.
 */
export function directLocalPlayerUrl(
  path: string,
  mediaType: LocalResourceMediaType,
  mediaSource: LocalMediaSource | undefined,
  transport: SourceTransport,
  scope?: LocalFileScope,
): string | null {
  if (mediaType === "image") return null;
  const sourceUrl = mediaSource?.directUrl?.(path, false);
  if (sourceUrl) return sourceUrl;
  if (!transport.capabilities.sameOriginUrls || mediaSource?.fetchBlob) {
    return null;
  }
  return buildMediaApiPath(path, mediaSource, scope);
}

/**
 * The API path the service worker can stream to a video or audio element when
 * the browser cannot address the server itself. Null wherever
 * {@link directLocalPlayerUrl} applies, for images, when a media source
 * supplies the bytes itself, and without a worker or a streaming transport.
 */
export function streamedLocalPlayerApiPath(
  path: string,
  mediaType: LocalResourceMediaType,
  mediaSource: LocalMediaSource | undefined,
  transport: SourceTransport,
  scope?: LocalFileScope,
): string | null {
  if (
    mediaType === "image" ||
    mediaSource?.fetchBlob ||
    transport.capabilities.sameOriginUrls ||
    !transport.capabilities.streamedResponses ||
    !transport.fetchStream ||
    !canStreamViewerMedia()
  ) {
    return null;
  }
  return buildMediaApiPath(path, mediaSource, scope);
}

export async function fetchLocalMediaBlob(
  path: string,
  mediaSource: LocalMediaSource | undefined,
  purpose: "inline" | "modal",
  transport = getSourceRuntimeRegistry().getCurrentSourceRuntime().transport,
  scope?: LocalFileScope,
  signal?: AbortSignal,
  { onProgress }: { onProgress?: MediaProgressListener } = {},
): Promise<Blob> {
  const apiPath = buildMediaApiPath(path, mediaSource, scope);
  if (!apiPath) {
    throw new Error("Media is outside this view");
  }
  if (!mediaSource?.fetchBlob)
    return fetchMediaBlob(apiPath, transport, signal, { onProgress });
  return mediaSource.fetchBlob(path, apiPath, purpose, signal, onProgress);
}
