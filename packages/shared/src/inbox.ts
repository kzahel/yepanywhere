import type {
  AgentActivity,
  AppSessionSummary,
  PendingInputType,
  ProviderRuntimeStatus,
  CreatedByPeerSummary,
} from "./app-types.js";
import type {
  SessionCreationStatus,
  SessionCreationProvenance,
} from "./session-creation.js";
import type { SessionInboxVisibility } from "./session-labels.js";
import type { SessionProviderPhase } from "./session-liveness.js";
import type { ProviderName, ThinkingConfig, EffortLevel } from "./types.js";

type RetryingProviderRuntimeStatus = Extract<
  Exclude<ProviderRuntimeStatus, null>,
  { kind: "retrying" }
>;
type TerminalProviderRuntimeStatus = Extract<
  Exclude<ProviderRuntimeStatus, null>,
  { kind: "terminal" }
>;

/**
 * Inbox row projection of a provider runtime status. It omits per-attempt
 * counters and diagnostics, so a retry that leaves the row's display unchanged
 * does not change the row, and the server caps `message`.
 */
export type InboxProviderRuntimeStatus =
  | Pick<
      RetryingProviderRuntimeStatus,
      | "kind"
      | "provider"
      | "reason"
      | "httpStatus"
      | "startedAt"
      | "retryAt"
      | "source"
      | "message"
    >
  | Pick<
      TerminalProviderRuntimeStatus,
      | "kind"
      | "provider"
      | "reason"
      | "httpStatus"
      | "message"
      | "occurredAt"
      | "source"
      | "scope"
    >;

/**
 * An item in the inbox representing a session that may need attention.
 */
export interface InboxItem {
  /** Absent on older servers and when the settings have not been observed. */
  modelConfig?: {
    provider: ProviderName;
    model?: string;
    thinking?: ThinkingConfig;
    effort?: EffortLevel;
  };
  creationProvenance?: SessionCreationProvenance;
  /** Normalized session labels; absent means none or an older server. */
  labels?: string[];
  /** Inbox tier visibility; absent means `default` or an older server. */
  inboxVisibility?: SessionInboxVisibility;
  nonHumanUserTurn?: AppSessionSummary["nonHumanUserTurn"];
  asyncQuestions?: AppSessionSummary["asyncQuestions"];
  sessionId: string;
  /**
   * Same-server session that created this one (`inbox-hierarchy`). Absent means
   * no creator, or one this server or principal does not report.
   */
  createdBySessionId?: string;
  createdByPeer?: CreatedByPeerSummary;
  creation?: SessionCreationStatus;
  projectId: string;
  projectName: string;
  sessionTitle?: string;
  updatedAt: string;
  customTitle?: string;
  isStarred?: boolean;
  pendingRequestId?: string;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  /** What an active session's provider is doing; absent on older servers. */
  providerPhase?: SessionProviderPhase;
  /** Provider retry/stop state (e.g. rate limited); absent when none or on older servers. */
  providerRuntimeStatus?: InboxProviderRuntimeStatus;
  hasUnread?: boolean;
  /** Pending registered waits on external work; v0 inbox reads only. */
  pendingWaitCount?: number;
}
