import type {
  InboxItem as SharedInboxItem,
  RetainedSessionCollectionState,
} from "@yep-anywhere/shared";

export type { InboxProviderRuntimeStatus } from "@yep-anywhere/shared";

export interface InboxItem extends Omit<SharedInboxItem, "sessionTitle"> {
  sessionTitle?: string | null;
  activityInferredFromInboxTier?: boolean;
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
