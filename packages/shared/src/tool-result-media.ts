export const TOOL_RESULT_MEDIA_REJECTION_REASONS = [
  "invalid-image-data",
  "source-unavailable",
  "storage-unavailable",
  "too-large",
  "unsupported-media",
] as const;

export type ToolResultMediaRejectionReason =
  (typeof TOOL_RESULT_MEDIA_REJECTION_REASONS)[number];

interface ToolResultMediaOrigin {
  /**
   * The bytes were read from a file the call named, not from the transcript,
   * so they are only for a reader of the session's folder.
   */
  fileBacked?: true;
}

export interface StoredToolResultMedia extends ToolResultMediaOrigin {
  state: "stored";
  toolCallId: string;
  id: string;
  mimeType: string;
  byteLength: number;
  width?: number;
  height?: number;
  filename?: string;
}

export interface RejectedToolResultMedia extends ToolResultMediaOrigin {
  state: "rejected";
  toolCallId: string;
  reason: ToolResultMediaRejectionReason;
  filename?: string;
  claimedMimeType?: string;
}

export type ToolResultMedia = StoredToolResultMedia | RejectedToolResultMedia;
