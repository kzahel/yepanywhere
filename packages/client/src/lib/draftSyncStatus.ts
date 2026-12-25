import type {
  DraftPayload,
  DraftSlot,
  DraftSnapshot,
} from "@yep-anywhere/shared";

/** Fired on `window` whenever the set of pending drafts may have changed. */
export const DRAFT_SYNC_STATUS_EVENT = "yep-draft-sync-status";

export interface PendingDraft {
  key: string;
  slot: DraftSlot;
  error?: string;
  recovery: boolean;
  local: DraftPayload;
  remote?: DraftSnapshot;
  submitted?: DraftPayload;
}
export type DraftResolution = "local" | "remote" | "combine";

export function announceDraftSyncStatus(): void {
  window.dispatchEvent(new Event(DRAFT_SYNC_STATUS_EVENT));
}
