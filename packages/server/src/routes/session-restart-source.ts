import type { ProviderName, UrlProjectId } from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/index.js";
import { normalizeSession } from "../sessions/normalization.js";
import { sessionOwnershipFromProcess } from "../sessions/session-runtime-overlay.js";
import { findSessionListSummaryAcrossProviders } from "../sessions/provider-resolution.js";
import type { Process } from "../supervisor/Process.js";
import type { Project, Session } from "../supervisor/types.js";
import {
  providerResolutionDeps,
  type SessionProviderResolutionDeps,
} from "./session-provider-resolution.js";
import { sdkMessagesToClientMessages } from "./session-sdk-history.js";

/** What the restart-source loader reads from the sessions route deps. */
export interface RestartSourceSessionDeps
  extends SessionProviderResolutionDeps {
  sessionMetadataService?: SessionMetadataService;
}

/**
 * The loader of a source session's whole normalized transcript, which the
 * restart, handoff, fork, rewind and preview routes read. A session with no
 * readable transcript falls back to its live process's message history.
 * Stateless; it reads `deps` at call time.
 */
export function createRestartSourceSessionLoader(
  deps: RestartSourceSessionDeps,
) {
  const loadRestartSourceSession = async (
    project: Project,
    sessionId: string,
    projectId: UrlProjectId,
    preferredProvider?: ProviderName,
    process?: Process,
  ): Promise<Session | null> => {
    const resolved = await findSessionListSummaryAcrossProviders(
      project,
      sessionId,
      projectId,
      providerResolutionDeps(deps),
      preferredProvider,
    );

    if (resolved) {
      const loaded = await resolved.source.reader.getSession(
        resolved.nativeSessionId,
        projectId,
        undefined,
        { includeOrphans: false },
      );
      if (loaded) {
        return normalizeSession(
          {
            ...loaded,
            summary: {
              ...loaded.summary,
              id: sessionId,
              provider: resolved.source.provider,
            },
          },
          {
            rewindRecords:
              deps.sessionMetadataService?.getRewindRecords?.(sessionId),
          },
        );
      }
    }

    if (process) {
      const messages = sdkMessagesToClientMessages(process.getMessageHistory());
      return {
        id: sessionId,
        projectId,
        title: null,
        fullTitle: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        messageCount: messages.length,
        ownership: sessionOwnershipFromProcess(process),
        provider: process.provider,
        model: process.resolvedModel ?? process.model,
        messages,
      };
    }

    return null;
  };

  return loadRestartSourceSession;
}
