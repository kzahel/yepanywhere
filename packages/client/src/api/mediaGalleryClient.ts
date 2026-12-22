import type {
  ClearMediaGalleryCacheResult,
  MediaGalleryPage,
  MediaGalleryQuery,
  MediaGalleryStatus,
} from "@yep-anywhere/shared/media-gallery";
import { toSourceTransportApiPath } from "../lib/sourceTransportPaths";
import type { SourceTransport } from "../lib/transport";

export function fetchMediaGalleryPage(
  query: MediaGalleryQuery,
  transport: Pick<SourceTransport, "fetch">,
  signal?: AbortSignal,
): Promise<MediaGalleryPage> {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return transport.fetch<MediaGalleryPage>(`/media?${params}`, { signal });
}

export function fetchMediaGalleryStatus(
  transport: Pick<SourceTransport, "fetch">,
  signal?: AbortSignal,
  options?: { forceRefresh?: boolean },
): Promise<MediaGalleryStatus> {
  const query = options?.forceRefresh ? "?refresh=1" : "";
  return transport.fetch<MediaGalleryStatus>(`/media/status${query}`, {
    signal,
  });
}

export function clearMediaGalleryCache(
  transport: Pick<SourceTransport, "fetch">,
): Promise<ClearMediaGalleryCacheResult> {
  return transport.fetch<ClearMediaGalleryCacheResult>("/media/cache", {
    method: "DELETE",
  });
}

export function mediaThumbApiPath(id: string, width: number): string {
  return `/api/media/${encodeURIComponent(id)}/thumb?w=${width}`;
}

export function mediaContentApiPath(id: string): string {
  return `/api/media/${encodeURIComponent(id)}/content`;
}

const MAX_UNMARKED_THUMBNAIL_BYTES = 512 * 1024;

export interface MediaThumbnailImage {
  blob: Blob;
  /** False for an original the server sent in place of a thumbnail. */
  isThumbnail: boolean;
}

// Servers before X-Yep-Thumbnail do not mark their responses. All thumbnails are
// WebP, and a larger body than this is an original.
function isThumbnailResponse(headers: Headers, blob: Blob): boolean {
  return (
    headers.get("x-yep-thumbnail") === "1" ||
    (headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ===
      "image/webp" &&
      blob.size <= MAX_UNMARKED_THUMBNAIL_BYTES)
  );
}

function isClientErrorStatus(status: unknown): boolean {
  return typeof status === "number" && status >= 400 && status < 500;
}

export async function fetchMediaThumbnail(
  id: string,
  width: number,
  transport: Pick<
    SourceTransport,
    "capabilities" | "fetchResponse" | "fetchStream"
  >,
  signal: AbortSignal,
): Promise<MediaThumbnailImage | null> {
  const path = toSourceTransportApiPath(mediaThumbApiPath(id, width));
  const response = await (transport.capabilities.streamedResponses &&
  transport.fetchStream
    ? transport.fetchStream(path, { signal })
    : transport.fetchResponse(path, { signal })
  ).catch((error: unknown) => {
    if (
      error instanceof Error &&
      "status" in error &&
      isClientErrorStatus(error.status)
    )
      return null;
    throw error;
  });
  if (!response || response.status === 204) return null;
  if (
    response.ok &&
    response.headers.get("content-type")?.startsWith("image/")
  ) {
    const blob = await response.blob();
    return { blob, isThumbnail: isThumbnailResponse(response.headers, blob) };
  }
  await response.body?.cancel();
  if (isClientErrorStatus(response.status)) return null;
  throw new Error(`Could not load media thumbnail (HTTP ${response.status})`);
}
