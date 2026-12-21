import type {
  MediaGalleryPage,
  MediaGalleryQuery,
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

export function mediaThumbApiPath(id: string, width: number): string {
  return `/api/media/${encodeURIComponent(id)}/thumb?w=${width}`;
}

export function mediaContentApiPath(id: string): string {
  return `/api/media/${encodeURIComponent(id)}/content`;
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
  const response =
    transport.capabilities.streamedResponses && transport.fetchStream
      ? await transport.fetchStream(path, { signal })
      : await transport.fetchResponse(path, { signal });
  if (response.status === 204) return null;
  if (
    !response.ok ||
    !response.headers.get("content-type")?.startsWith("image/")
  ) {
    await response.body?.cancel();
    return null;
  }
  return response.blob();
}
