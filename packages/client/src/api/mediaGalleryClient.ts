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

export interface MediaThumbnailImage {
  blob: Blob;
  /** False for an original the server sent in place of a thumbnail. */
  isThumbnail: boolean;
}

// Servers before X-Yep-Thumbnail do not mark their thumbnails, but give them a
// strong ETag. Every version gives a fallback original a weak one.
function isThumbnailResponse(headers: Headers): boolean {
  if (headers.get("x-yep-thumbnail") === "1") return true;
  const etag = headers.get("etag");
  return !!etag && !etag.startsWith("W/");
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
    return {
      blob: await response.blob(),
      isThumbnail: isThumbnailResponse(response.headers),
    };
  }
  await response.body?.cancel();
  if (isClientErrorStatus(response.status)) return null;
  throw new Error(`Could not load media thumbnail (HTTP ${response.status})`);
}
