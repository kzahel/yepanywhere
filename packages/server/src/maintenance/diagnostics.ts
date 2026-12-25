import { markdownAugmentCacheDiagnostics } from "../augments/markdown-augments.js";
import { highlightWorker } from "../highlighting/highlight-worker-host.js";
import { highlightCacheDiagnostics } from "../highlighting/index.js";
import type { SessionIndexService } from "../indexes/SessionIndexService.js";
import type { ProjectWorktreeSubscriptionManager } from "../projects/projectWorktreeSubscriptionManager.js";
import { projectPathCacheDiagnostics } from "../projects/projectPathIndex.js";
import { relayResponseSerializationDiagnostics } from "../routes/ws-relay-response-payload.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import type { ClaudeTranscriptCache } from "../sessions/claude-transcript-cache.js";
import { codexEntryCacheBudget } from "../sessions/codex-entry-cache-budget.js";
import { getProviderSqliteWorker } from "../storage/provider-sqlite-worker-host.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { ProviderSessionWatcherRegistry } from "../watcher/ProviderSessionWatcherRegistry.js";

export interface MaintenanceDiagnosticsSources {
  claudeTranscripts: Pick<ClaudeTranscriptCache, "getStats">;
  sessionIndex: Pick<SessionIndexService, "getDebugStats">;
  sessionCatalog: Pick<RetainedSessionCollections, "getDiagnostics">;
  providerSessionWatchers: Pick<
    ProviderSessionWatcherRegistry,
    "getDiagnostics"
  >;
  externalTracker?: Pick<ExternalSessionTracker, "getDiagnostics">;
  liveWorktree: Pick<ProjectWorktreeSubscriptionManager, "diagnostics">;
}

/**
 * The `diagnostics` of the maintenance `GET /status`: counters already kept in
 * memory, read without work and without transcript text or filesystem paths.
 */
export function createMaintenanceDiagnostics(
  sources: MaintenanceDiagnosticsSources,
) {
  return () => {
    const catalog = sources.sessionCatalog.getDiagnostics();
    return {
      caches: {
        claudeTranscript: sources.claudeTranscripts.getStats(),
        codexEntries: codexEntryCacheBudget.getStats(),
        markdownAugments: markdownAugmentCacheDiagnostics(),
        projectPaths: projectPathCacheDiagnostics(),
        highlightCache: highlightCacheDiagnostics(),
        highlightWorker: highlightWorker.getStats(),
        providerSqliteWorker: getProviderSqliteWorker().getStats(),
        sessionIndex: sources.sessionIndex.getDebugStats(),
        sessionCatalogWorkingSet: catalog.workingSet,
      },
      sessionCatalog: catalog.service,
      relay: {
        responseSerialization: relayResponseSerializationDiagnostics(),
      },
      background: {
        providerSessionWatchers:
          sources.providerSessionWatchers.getDiagnostics(),
        externalSessionTracker:
          sources.externalTracker?.getDiagnostics() ?? null,
        liveWorktree: sources.liveWorktree.diagnostics(),
      },
    };
  };
}
