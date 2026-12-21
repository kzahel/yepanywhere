import type { ProviderName } from "./types.js";

export type MediaGalleryKind = "image" | "video";
export type MediaGallerySource = "attachment" | "tool_result" | "markdown_path";

export interface MediaGalleryItem {
  id: string;
  sessionId: string;
  projectId: string;
  provider: ProviderName;
  timestampMs: number;
  mediaKind: MediaGalleryKind;
  sourceKind: MediaGallerySource;
  role: "user" | "assistant" | "tool";
  label: string;
  mimeType: string;
  width?: number;
  height?: number;
  byteLength?: number;
  filePath?: string;
  mediaId?: string;
  messageId: string;
  sessionTitle?: string;
  projectName?: string;
}

export interface MediaGalleryQuery {
  projectId?: string;
  sessionId?: string;
  mediaKind?: "all" | MediaGalleryKind;
  sourceKind?: "all" | MediaGallerySource;
  search?: string;
  dedup?: boolean;
  limit?: number;
  cursor?: string;
}

export interface MediaGalleryPage {
  items: MediaGalleryItem[];
  nextCursor: string | null;
  indexing: {
    inProgress: boolean;
    indexedSessions: number;
    totalSessions: number;
  };
}
