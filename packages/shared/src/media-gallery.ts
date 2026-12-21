import type { ProviderName } from "./types.js";

export type MediaGalleryBackfillMode = "off" | "recent";

export interface MediaGallerySettings {
  enabled: boolean;
  backfill: MediaGalleryBackfillMode;
  recentDays: number;
  videoThumbnails: boolean;
}

export const MIN_MEDIA_GALLERY_RECENT_DAYS = 1;
export const MAX_MEDIA_GALLERY_RECENT_DAYS = 90;
export const DEFAULT_MEDIA_GALLERY_RECENT_DAYS = 14;

export const DEFAULT_MEDIA_GALLERY_SETTINGS: Readonly<MediaGallerySettings> = {
  enabled: false,
  backfill: "off",
  recentDays: DEFAULT_MEDIA_GALLERY_RECENT_DAYS,
  videoThumbnails: false,
};

function settingsRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

function isBackfillMode(value: unknown): value is MediaGalleryBackfillMode {
  return value === "off" || value === "recent";
}

function isRecentDays(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_MEDIA_GALLERY_RECENT_DAYS &&
    value <= MAX_MEDIA_GALLERY_RECENT_DAYS
  );
}

export function normalizeMediaGallerySettings(
  raw: unknown,
): MediaGallerySettings {
  const { enabled, backfill, recentDays, videoThumbnails } =
    settingsRecord(raw) ?? {};
  const defaults = DEFAULT_MEDIA_GALLERY_SETTINGS;
  return {
    enabled: typeof enabled === "boolean" ? enabled : defaults.enabled,
    backfill: isBackfillMode(backfill) ? backfill : defaults.backfill,
    recentDays: isRecentDays(recentDays) ? recentDays : defaults.recentDays,
    videoThumbnails:
      typeof videoThumbnails === "boolean"
        ? videoThumbnails
        : defaults.videoThumbnails,
  };
}

export function parseMediaGallerySettings(
  raw: unknown,
  current?: MediaGallerySettings,
): { value?: MediaGallerySettings; error?: string } {
  const record = settingsRecord(raw);
  if (!record) return { error: "mediaGallery must be an object" };
  const value = { ...(current ?? DEFAULT_MEDIA_GALLERY_SETTINGS) };
  for (const [key, field] of Object.entries(record)) {
    switch (key) {
      case "enabled":
        if (typeof field !== "boolean")
          return { error: "mediaGallery.enabled must be a boolean" };
        value.enabled = field;
        break;
      case "backfill":
        if (!isBackfillMode(field))
          return { error: "mediaGallery.backfill must be off or recent" };
        value.backfill = field;
        break;
      case "recentDays":
        if (!isRecentDays(field))
          return {
            error: `mediaGallery.recentDays must be an integer between ${MIN_MEDIA_GALLERY_RECENT_DAYS} and ${MAX_MEDIA_GALLERY_RECENT_DAYS}`,
          };
        value.recentDays = field;
        break;
      case "videoThumbnails":
        if (typeof field !== "boolean")
          return { error: "mediaGallery.videoThumbnails must be a boolean" };
        value.videoThumbnails = field;
        break;
      default:
        return { error: `Unknown mediaGallery setting: ${key}` };
    }
  }
  return { value };
}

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

export interface MediaGalleryCacheStats {
  indexedItems: number;
  thumbnailCount: number;
  thumbnailBytes: number;
}

export interface MediaGalleryStatus {
  ffmpegAvailable: boolean;
  cache: MediaGalleryCacheStats;
}

export interface ClearMediaGalleryCacheResult {
  clearedItems: number;
  clearedThumbnails: number;
  freedBytes: number;
}
