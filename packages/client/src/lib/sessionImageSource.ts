import type { ToolResultMedia } from "@yep-anywhere/shared";
import type { LocalMediaSource } from "../components/LocalMediaModal";

export function getStoredImageMediaId(
  media: readonly ToolResultMedia[] | undefined,
): string | undefined {
  for (const entry of media ?? []) {
    if (entry.state === "stored" && entry.mimeType.startsWith("image/")) {
      return entry.id;
    }
  }
  return undefined;
}

export function sessionImageSource(
  projectId: string | undefined,
  sessionId: string | undefined,
  mediaId: string | undefined,
): LocalMediaSource | undefined {
  if (!mediaId || !projectId || !sessionId) return undefined;
  const apiPath = `/api/projects/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionId)}/media/${encodeURIComponent(mediaId)}`;
  return { buildApiPath: () => apiPath };
}
