import type { UrlProjectId } from "@yep-anywhere/shared";
import { contextSummaryTitle } from "../sessions/injected-context-title.js";
import type { EventBus } from "../watcher/index.js";
import { toSessionSummary } from "./cached-summary-projection.js";
import type {
  CachedSessionSummary,
  SessionIndexState,
} from "./session-index-types.js";

/**
 * Emit bus events for sessions a background validation changed, so clients
 * that were served a stale response converge without refetching. Unchanged
 * entries keep their object identity through runFullValidation (only
 * changed rows are reassigned), so reference comparison is exact. Deleted
 * sessions have no removal event; they disappear on the next refetch.
 */
export function emitBackgroundIndexChanges(
  eventBus: EventBus | null,
  index: SessionIndexState,
  before: Map<string, CachedSessionSummary>,
  projectId: UrlProjectId,
): void {
  if (!eventBus) {
    return;
  }
  const timestamp = new Date().toISOString();
  for (const [sessionId, cached] of Object.entries(index.sessions)) {
    if (cached.isEmpty) continue;
    const previous = before.get(sessionId);
    if (previous === cached) continue;
    if (!previous || previous.isEmpty) {
      eventBus.emit({
        type: "session-created",
        session: toSessionSummary(sessionId, cached, projectId),
        timestamp,
      });
      continue;
    }
    eventBus.emit({
      type: "session-updated",
      sessionId,
      projectId,
      title: contextSummaryTitle(cached).title,
      messageCount: cached.messageCount,
      updatedAt: cached.updatedAt,
      contextUsage: cached.contextUsage,
      model: cached.model,
      lastAgentText: cached.lastAgentText,
      asyncQuestions: cached.asyncQuestions,
      timestamp,
    });
  }
}
