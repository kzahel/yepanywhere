import type {
  ClearMediaGalleryCacheResult,
  MediaGalleryPage,
  MediaGalleryQuery,
  MediaGalleryStatus,
} from "@yep-anywhere/shared/media-gallery";
import {
  fetchThumbnailResponse,
  readThumbnailImage,
  type ThumbnailImage,
} from "../lib/inlineThumbLoader";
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

function clientErrorAsNone(error: unknown): null {
  if (
    error instanceof Error &&
    "status" in error &&
    typeof error.status === "number" &&
    error.status >= 400 &&
    error.status < 500
  )
    return null;
  throw error;
}

/** Null when this item has no thumbnail; rejects when a retry could help. */
export async function fetchMediaThumbnail(
  id: string,
  width: number,
  transport: Pick<
    SourceTransport,
    "capabilities" | "fetchResponse" | "fetchStream"
  >,
  signal: AbortSignal,
): Promise<ThumbnailImage | null> {
  const response = await fetchThumbnailResponse(
    mediaThumbApiPath(id, width),
    transport,
    signal,
  ).catch(clientErrorAsNone);
  if (!response || response.status === 204) return null;
  const image = await readThumbnailImage(response, signal).catch(
    clientErrorAsNone,
  );
  // Gallery servers before X-Yep-Thumbnail do not mark their thumbnails, but
  // give them a strong ETag. This route gives a fallback original a weak one.
  return (
    image && {
      ...image,
      isThumbnail:
        image.isThumbnail || (!!image.etag && !image.etag.startsWith("W/")),
    }
  );
}
