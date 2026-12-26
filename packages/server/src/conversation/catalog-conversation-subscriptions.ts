import { isYaSessionId } from "@yep-anywhere/shared";
import type { SessionIndexService } from "../indexes/index.js";
import type { SessionMetadataService } from "../metadata/index.js";
import { decodeProjectId, getProjectIdentityKey } from "../projects/paths.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import {
  inOwnFolder,
  projectCatalogIdentities,
} from "../sessions/catalog-identity.js";
import type { createSessionReaders } from "../sessions/session-readers.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { EventBus, FocusedSessionWatchManager } from "../watcher/index.js";
import type { ConversationSourceDependencies } from "./conversation-source.js";
import { ConversationSubscriptions } from "./conversation-subscriptions.js";
import { createProviderConversationSource } from "./provider-conversation-source.js";
import { filedProjectId } from "../metadata/session-working-project.js";

type SessionReaders = ReturnType<typeof createSessionReaders>;

/** The AppOptions services conversation subscriptions read. */
interface CatalogConversationOptions {
  eventBus?: EventBus;
  sessionMetadataService?: SessionMetadataService;
  sessionIndexService?: SessionIndexService;
}

interface CatalogConversationDeps
  extends Pick<SessionReaders, "readerFactory"> {
  retainedCollections: RetainedSessionCollections;
  sessionReadLifetime: AbortController;
  supervisor: Supervisor;
  focusedSessionWatchManager: FocusedSessionWatchManager;
}

/** Finds a session's transcript row, by its exact native identity if it has one. */
export function catalogConversationRows(
  options: Pick<CatalogConversationOptions, "sessionMetadataService">,
  {
    retainedCollections,
    sessionReadLifetime,
  }: Pick<
    CatalogConversationDeps,
    "retainedCollections" | "sessionReadLifetime"
  >,
): ConversationSourceDependencies["resolve"] {
  return async (sessionId, signal) => {
    signal?.throwIfAborted();
    const identity = isYaSessionId(sessionId)
      ? options.sessionMetadataService?.identities.resolveYa(sessionId)
      : undefined;
    if (identity && !identity.native) return undefined;
    const rows = await retainedCollections.readNativeRows([
      String(identity?.native?.id ?? sessionId),
    ]);
    signal?.throwIfAborted();
    if (identity?.native) {
      const native = identity.native;
      const candidates = rows.filter(
        (row) =>
          row.sessionId === native.id &&
          row.catalogFamily === native.family &&
          row.nativeStorageScope === native.storageScope,
      );
      const row = candidates.length === 1 ? candidates[0] : undefined;
      const originalPath = decodeProjectId(identity.projectId);
      // A bound Claude transcript is the saved session whatever folder
      // Claude ran in (a link, a worktree), as the catalogue projects it.
      if (
        !row ||
        (row.catalogFamily !== "claude" &&
          (row.projectId !== identity.projectId ||
            getProjectIdentityKey(row.projectPath) !==
              getProjectIdentityKey(originalPath)))
      )
        return undefined;
      return {
        ...row,
        sessionId: identity.sessionId,
        provider: identity.provider,
        nativeSessionId: native.id,
        projectId: identity.projectId,
        projectPath: originalPath,
        projectIdentityKey: getProjectIdentityKey(originalPath),
      };
    }
    // Explicit legacy native catalogue evidence; unrelated public claims
    // never become fallback source addresses for a stored session.
    const candidates = rows.filter((row) => row.sessionId === sessionId);
    const row = candidates.length === 1 ? candidates[0] : undefined;
    // Saved pre-format-3 rows are not authority for an ancestor namespace.
    // Leave the source unresolved so the incumbent catalogue publication
    // can retry it once actual native scope evidence has been rebuilt.
    if (!row || (row.catalogFamily === "codex" && !row.nativeStorageScope))
      return undefined;
    const [projected] = await projectCatalogIdentities(
      [row],
      options.sessionMetadataService,
      signal ?? sessionReadLifetime.signal,
    );
    return projected && inOwnFolder(projected);
  };
}

/**
 * Conversation subscriptions whose sources are resolved from the retained
 * session catalog, by exact native identity where the session has one.
 */
export function createCatalogConversationSubscriptions(
  options: CatalogConversationOptions,
  {
    readerFactory,
    retainedCollections,
    sessionReadLifetime,
    supervisor,
    focusedSessionWatchManager,
  }: CatalogConversationDeps,
): ConversationSubscriptions {
  return new ConversationSubscriptions(
    createProviderConversationSource({
      readerFactory,
      metadata: options.sessionMetadataService,
      sessionIndexService: options.sessionIndexService,
      resolve: catalogConversationRows(options, {
        retainedCollections,
        sessionReadLifetime,
      }),
      getProcess: (sessionId) => supervisor.getProcessForSession(sessionId),
      watch: (row, invalidate) =>
        focusedSessionWatchManager.subscribe(
          {
            sessionId: row.sessionId,
            projectId: filedProjectId(
              options.sessionMetadataService,
              options.sessionMetadataService?.getMetadata(row.sessionId),
              row.projectId,
            ),
            providerHint: row.provider ?? row.catalogFamily,
          },
          invalidate,
        ),
      eventBus: options.eventBus,
    }),
  );
}
