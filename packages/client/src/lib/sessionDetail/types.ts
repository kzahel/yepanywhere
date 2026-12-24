import type { MarkdownAugment } from "@yep-anywhere/shared";
import type {
  DeferredQueueMessage,
  PaginationInfo,
} from "../../api/sessionApiTypes";
import type { Message, SessionMetadata } from "../../types";
import type {
  SessionRouteScrollSnapshot,
  SessionRouteSnapshot,
} from "../sessionRouteSnapshots";
import type { ActiveWindowStructuralKind } from "./activeWindowTrimPolicy";

export type MarkdownAugmentMap = Record<string, MarkdownAugment>;

export interface SessionDetailState {
  messages: Message[];
  session: SessionMetadata | null;
  pagination?: PaginationInfo;
  markdownAugments: MarkdownAugmentMap;
  /** Launch call to child id, for children whose summary names no call. */
  toolUseToAgentEntries: Array<[string, string]>;
  lastMessageId?: string;
  maxPersistedTimestampMs: number;
  deferredMessages: DeferredQueueMessage[];
  /** Ephemeral mount/store signal incremented only by an accepted auto-trim. */
  activeWindowTrimRevision: number;
}

export type SessionDetailAction =
  | {
      type: "restoreRouteSnapshot";
      snapshot: SessionRouteSnapshot;
    }
  | {
      type: "loadPersistedTranscript";
      messages: Message[];
      session: SessionMetadata;
      pagination?: PaginationInfo;
      markdownAugments?: MarkdownAugmentMap;
      toolUseToAgentEntries?: Array<[string, string]>;
      deferredMessages?: DeferredQueueMessage[];
      scrollSnapshot?: SessionRouteScrollSnapshot;
    }
  | {
      type: "setSessionMetadata";
      session: SessionMetadata | null;
    }
  | {
      type: "applyStreamMessage";
      message: Message;
      fromBufferedReplay?: boolean;
      streamingEnabled?: boolean;
    }
  | {
      type: "upsertStreamingPlaceholder";
      message: Message;
    }
  | {
      type: "registerToolUseAgent";
      toolUseId: string;
      agentId: string;
    }
  | {
      type: "clearStreamingPlaceholders";
    }
  | {
      type: "removeUnconfirmedSelfSend";
      tempId: string;
    }
  | {
      type: "applyCatchupMessages";
      messages: Message[];
      session?: SessionMetadata;
      pagination?: PaginationInfo;
    }
  | {
      type: "replaceTailWindow";
      messages: Message[];
      session: SessionMetadata;
      pagination?: PaginationInfo;
    }
  | {
      type: "trimLoadedWindow";
      startMessageId: string;
      reason: ActiveWindowStructuralKind;
      nowMs: number;
    }
  | {
      type: "prependOlderMessages";
      messages: Message[];
      pagination?: PaginationInfo;
    }
  | {
      /** Complete copies of loaded messages; fills trimmed rows in place. */
      type: "hydrateTrimmedMessages";
      messages: Message[];
    }
  | {
      type: "applyFinalMarkdownAugment";
      messageId: string;
      augment: MarkdownAugment;
    };
