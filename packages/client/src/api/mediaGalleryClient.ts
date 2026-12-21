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
): Promise<Blob | null> {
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
    return response.blob();
  }
  await response.body?.cancel();
  if (isClientErrorStatus(response.status)) return null;
  throw new Error(`Could not load media thumbnail (HTTP ${response.status})`);
}
