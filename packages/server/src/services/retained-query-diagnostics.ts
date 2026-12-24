import { getLogger } from "../logging/logger.js";
import { boundedErrorMetadata } from "../logging/stall-recording.js";

const RETAINED_QUERY_SLOW_LOG_MS = 250;

export type RetainedQueryOperation =
  | "project_cards"
  | "recent_visits"
  | "api_status"
  | "api_page"
  | "page"
  | "sidebar"
  | "all"
  | "inbox";

/** Where a retained query answered from less than its complete index. */
export type RetainedQueryFallback =
  | "project_cards_from_saved_creations"
  | "lineage_withheld"
  | "dirty_mark_failed";

export function reportRetainedQueryTiming(timing: {
  operation: RetainedQueryOperation;
  durationMs: number;
  /** Time spent behind earlier queries on the shared index, not in this one. */
  queuedMs: number;
  synchronizeMs: number;
  /** Whether the whole index was rebuilt rather than brought up to date. */
  rebuilt: boolean;
  failed: boolean;
}): void {
  if (timing.durationMs < RETAINED_QUERY_SLOW_LOG_MS) return;
  getLogger().warn(
    {
      event: "retained_query_slow",
      ...timing,
      durationMs: Math.round(timing.durationMs),
      queuedMs: Math.round(timing.queuedMs),
      synchronizeMs: Math.round(timing.synchronizeMs),
    },
    "RETAINED_QUERY: slow query",
  );
}

/** SQLite and filesystem messages can name paths, so only the code is kept. */
export function reportRetainedQueryFallback(
  fallback: RetainedQueryFallback,
  error: unknown,
): void {
  getLogger().warn(
    {
      event: "retained_query_fallback",
      fallback,
      ...boundedErrorMetadata(error),
    },
    "RETAINED_QUERY: answered from a fallback",
  );
}
