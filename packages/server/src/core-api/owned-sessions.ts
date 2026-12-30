import { sessionBusyness } from "./session-busyness.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { Process } from "../supervisor/Process.js";
import {
  filedProjectId,
  sessionWorktreePath,
  type WorktreeFiling,
} from "../metadata/session-working-project.js";

/**
 * Providers whose retained idle session reads as `background`. Their retained
 * work ends by itself. A Claude session can be held for the process's lifetime
 * by a cron or dev server, so it reads `idle` and callers waiting for idle
 * still see its turn end.
 */
const BACKGROUND_STATE_PROVIDERS = new Set([
  "antigravity",
  "codex",
  "codex-oss",
]);

/**
 * v0 session state: compacting while a YA-scheduled compaction runs, which
 * the provider reports as an ordinary turn. Compaction started by typed
 * provider text is not detected here.
 */
export function apiSessionState(
  process: Pick<
    Process,
    "state" | "getDeferredQueueSummary" | "provider" | "isRetainingProviderWork"
  >,
): string {
  return process
    .getDeferredQueueSummary()
    .some((entry) => entry.compactionGate?.state === "compacting")
    ? "compacting"
    : BACKGROUND_STATE_PROVIDERS.has(process.provider) &&
        process.state.type === "idle" &&
        process.isRetainingProviderWork()
      ? "background"
      : process.state.type;
}

/** Active native owners that may not yet appear in the retained catalog. */
export function ownedApiSessions(
  supervisor: Pick<Supervisor, "getAllProcesses">,
  metadataService:
    | (Pick<SessionMetadataService, "getMetadata"> & WorktreeFiling)
    | undefined,
) {
  return supervisor
    .getAllProcesses()
    .filter((process) => !process.isTerminated)
    .map((process) => {
      const info = process.getInfo();
      const metadata = metadataService?.getMetadata(process.sessionId);
      return {
        id: process.sessionId,
        projectId: filedProjectId(metadataService, metadata, process.projectId),
        worktreePath: sessionWorktreePath(
          metadataService,
          metadata,
          process.launchProjectId,
        ),
        provider: process.provider,
        title: metadata?.customTitle ?? info.sessionTitle,
        hasCustomTitle: Boolean(metadata?.customTitle),
        createdByUser: metadata?.createdByUser,
        apiClient: metadata?.apiClient,
        labels: metadata?.labels?.length ? metadata.labels : undefined,
        inboxVisibility:
          metadata?.inboxVisibility === "default"
            ? undefined
            : metadata?.inboxVisibility,
        updatedAt: info.startedAt,
        state: apiSessionState(process),
        ...sessionBusyness(process),
      };
    });
}
