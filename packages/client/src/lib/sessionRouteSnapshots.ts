import type { MarkdownAugment } from "@yep-anywhere/shared";
import type { PaginationInfo } from "../api/sessionApiTypes";
import type { Message, SessionMetadata } from "../types";

export type MarkdownAugmentMap = Record<string, MarkdownAugment>;

/**
 * Serializable transcript-window DTOs for warm route reveals; runtime
 * ownership lives in `SessionDetailMemoryCache`.
 */
export interface SessionRouteScrollSnapshot {
  atBottom: boolean;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  anchor?: {
    id: string;
    topOffset: number;
    previousId?: string;
    nextId?: string;
    timestampMs?: number;
  };
  completedTurn?: {
    id: string;
    timestampMs?: number;
  };
  /** Furthest transcript position visibly reached by this viewport. */
  seenTurn?: {
    id: string;
    timestampMs?: number;
    activityIndex?: number;
  };
  following?: boolean;
  updatedAtMs: number;
}

export interface SessionRouteSnapshot {
  messages: Message[];
  session: SessionMetadata;
  pagination?: PaginationInfo;
  markdownAugments?: MarkdownAugmentMap;
  toolUseToAgentEntries: Array<[string, string]>;
  lastMessageId?: string;
  maxPersistedTimestampMs: number;
  scrollSnapshot?: SessionRouteScrollSnapshot;
}
