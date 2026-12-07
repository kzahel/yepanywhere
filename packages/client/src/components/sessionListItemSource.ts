import type { SessionCollectionRecord } from "../lib/clientSummaryCollections";

/**
 * Row data already resolved from a specific source, such as a merged
 * multi-host Inbox row. With it a session row reads nothing per session from
 * the shell's current source, so a session id that collides across hosts
 * cannot borrow the current host's delivery flag or async questions.
 */
export interface SessionListItemSource {
  sourceKey: string;
  nonHumanUserTurn: SessionCollectionRecord["nonHumanUserTurn"];
  asyncQuestionsRow: SessionCollectionRecord | null;
}
