import type {
  AgentActivity,
  AppSessionSummary,
  PendingInputType,
  ProviderRuntimeStatus,
  RetainedSessionCollectionState,
  SessionCreationProvenance,
  SessionInboxVisibility,
  SessionProviderPhase,
  ProviderName,
  ThinkingConfig,
  EffortLevel,
} from "@yep-anywhere/shared";
import { fetchJSON } from "./sourceApiFetch";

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
  projectId: string;
  projectName: string;
  sessionTitle?: string | null;
  updatedAt: string;
  customTitle?: string;
  isStarred?: boolean;
  pendingInputType?: PendingInputType;
  activity?: AgentActivity;
  /** What an active session's provider is doing; absent on older servers. */
  providerPhase?: SessionProviderPhase;
  /** Provider retry/stop state (e.g. rate limited); absent when none or on older servers. */
  providerRuntimeStatus?: InboxProviderRuntimeStatus;
  activityInferredFromInboxTier?: boolean;
  hasUnread?: boolean;
}

/**
 * Inbox response with sessions categorized into priority tiers.
 */
export interface InboxResponse {
  catalog?: RetainedSessionCollectionState;
  needsAttention: InboxItem[];
  active: InboxItem[];
  recentActivity: InboxItem[];
  unread8h: InboxItem[];
  unread24h: InboxItem[];
  /**
   * Unarchived ancestors of tier rows that are in no tier, by session id.
   * Absent when there are none and on servers without `inbox-hierarchy`.
   */
  parents?: Readonly<Record<string, InboxItem>>;
  /**
   * Unarchived created children in no tier, by the id of a tier row or
   * `parents` entry. A child listed in `parents` is included in the count.
   */
  hiddenChildCounts?: Readonly<Record<string, number>>;
}

/**
 * `GET /inbox`. Pass `includeHidden` only to servers advertising
 * `session-labels`; it reveals sessions their Inbox visibility would hide.
 */
export function getInboxRequest(
  projectId?: string,
  summaryMode?: "retained",
  includeHidden?: boolean,
) {
  const params = new URLSearchParams();
  if (projectId) params.set("projectId", projectId);
  if (summaryMode) params.set("summaryMode", summaryMode);
  if (includeHidden) params.set("includeHidden", "1");
  return fetchJSON<InboxResponse>(params.size ? `/inbox?${params}` : "/inbox");
}
