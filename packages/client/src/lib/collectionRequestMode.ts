import type { ClientSummarySourceKey } from "./clientSummaryStore";

/**
 * Whether a session-collection read asks the server for its retained summaries
 * or for the complete walk.
 */
export type CollectionRequestMode = "retained" | "complete";

export interface CollectionRequestModeOptions {
  /**
   * A text query. Retained rows answer fewer fields than the complete walk, so
   * a search always reads the complete path.
   */
  searchQuery?: string;
  /** The source this caller is on now, read when the request is built. */
  currentSourceKey: () => ClientSummarySourceKey;
}

/**
 * Decides how one session-collection request reads.
 *
 * Throws `Session source changed` when the source moved before a queued
 * request started: it would read a server this caller has left, and every
 * caller abandons the request on that error.
 */
export function collectionRequestMode(
  sourceKey: ClientSummarySourceKey,
  options: CollectionRequestModeOptions,
): CollectionRequestMode {
  if (options.currentSourceKey() !== sourceKey) {
    throw new Error("Session source changed");
  }
  return options.searchQuery ? "complete" : "retained";
}
