import { DEFAULT_PROVIDER } from "@yep-anywhere/shared";
import type { CachedSessionSummary } from "./session-index-types.js";

// This version gates every provider's persisted summary index, and also dates
// the entries an index holds so a one-shot repair can name the readers it
// corrects. Bump it for an incompatible on-disk shape, or to end such a
// repair; do not bump it for provider-specific interpretation changes that
// can correct gradually as sessions are modified.
export const CURRENT_VERSION = 5;
// Predecessors with the same on-disk shape, accepted so an install that wrote
// one keeps its index: 3 shipped, 4 was an unshipped semantic cachebuster, and
// 5 only records that `isEmpty` entries were written by a reader that means
// them. A rollback to a build predating 5 pays one rebuild.
export const STRUCTURALLY_COMPATIBLE_VERSIONS: ReadonlySet<number> = new Set([
  3,
  4,
  CURRENT_VERSION,
]);
// Indexes written before this version may hold `isEmpty: true` for a
// setup-only Claude session that current readers summarize.
const CLAUDE_EMPTY_SUMMARY_REPAIR_VERSION = 5;
const CLAUDE_LOCAL_COMMAND_CAVEAT_TITLE_PREFIX = "<local-command-caveat>";

export function needsClaudeSummaryRefresh(
  summary: CachedSessionSummary,
  persistedVersion: number,
): boolean {
  if (
    summary.provider !== DEFAULT_PROVIDER &&
    summary.provider !== "claude-gateway" &&
    summary.provider !== "claude-ollama"
  ) {
    return false;
  }
  // Older readers treated setup-only Claude sessions as absent. Reparse those
  // negative cache entries so existing sessions can open without a file change.
  // Current writers still record genuine emptiness, so the repair is keyed on
  // the version that wrote the entry: keyed on the field, it would delete and
  // reparse every unreadable Claude transcript on every load, forever.
  if (
    summary.isEmpty &&
    persistedVersion < CLAUDE_EMPTY_SUMMARY_REPAIR_VERSION
  ) {
    return true;
  }
  const fullTitle = summary.fullTitle ?? summary.title;
  return (
    fullTitle
      ?.trimStart()
      .startsWith(CLAUDE_LOCAL_COMMAND_CAVEAT_TITLE_PREFIX) ?? false
  );
}

export function migrateCachedForkLineage(
  summary: CachedSessionSummary,
): boolean {
  if (!summary.parentSessionId || summary.parentSessionKind) {
    return false;
  }
  // Provider summaries never owned the interactive `/btw` Mother link. Before
  // the lineage split, Codex `forked_from_id` was cached in parentSessionId.
  // Returns whether the summary changed.
  summary.forkedFromSessionId ??= summary.parentSessionId;
  delete summary.parentSessionId;
  return true;
}
