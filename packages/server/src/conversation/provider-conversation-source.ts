import { basename, dirname } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  type ProviderName,
} from "@yep-anywhere/shared";
import type { SessionIndexService } from "../indexes/SessionIndexService.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { SessionReaderFactory } from "../sessions/types.js";
import type {
  ConversationRowBatch,
  ConversationRowQuery,
} from "../sessions/conversation-row-types.js";
import { readAntigravitySearchText } from "../sessions/antigravity-search-text.js";
import type {
  IssueReadOptions,
  IssueTextBatch,
} from "../sessions/issue-text-types.js";
import { codexSavedCopies } from "../sessions/codex-saved-copies.js";
import { normalizeSession } from "../sessions/normalization.js";
import type { Message } from "@yep-anywhere/shared/transcript/message";
import { selectConversationWindow } from "../sessions/conversation-window.js";
import { antigravityRowRetired } from "../sdk/providers/antigravity-owners.js";
import {
  MAX_PROJECTION_INPUT_BYTES,
  MAX_PROJECTION_RECORDS,
} from "./conversation-projection.js";
import {
  createConversationSource,
  type ConversationSourceDependencies,
} from "./conversation-source.js";
import { withoutUnreturnedContent } from "./conversation-payload.js";
import { placeQueuedInputsAtDelivery } from "./live-rows.js";

type ConversationSourceRow = NonNullable<
  Awaited<ReturnType<ConversationSourceDependencies["resolve"]>>
>;

/** The app's native reader for one saved session. */
function rowReader(
  readerFactory: SessionReaderFactory,
  row: ConversationSourceRow,
) {
  const nativeId = row.nativeSessionId ?? row.sessionId;
  const scope =
    row.nativeStorageScope ??
    (row.catalogFamily === "claude" && row.location.kind === "file"
      ? dirname(row.location.path)
      : undefined);
  if (!scope) throw new Error("Conversation native scope unavailable");
  const reader = readerFactory(
    {
      id: row.projectId,
      path: row.projectPath,
      name: basename(row.projectPath),
      provider: (row.provider ?? row.catalogFamily) as ProviderName,
      sessionDir: scope,
      sessionCount: 0,
      activeOwnedCount: 0,
      activeExternalCount: 0,
      lastActivity: row.updatedAt,
    },
    nativeSessionRef(row.catalogFamily, scope, parseNativeSessionId(nativeId)),
  );
  return { reader, nativeId, scope };
}

/** Reads one saved session forward, where its harness can. */
export function createConversationRowReader(deps: {
  resolve: ConversationSourceDependencies["resolve"];
  readerFactory: SessionReaderFactory;
}) {
  return async (
    sessionId: string,
    signal: AbortSignal,
  ): Promise<
    ((query: ConversationRowQuery) => Promise<ConversationRowBatch>) | undefined
  > => {
    const row = await deps.resolve(sessionId, signal);
    // A compressed rollout, for one, has no bounded forward reader.
    if (row?.location.kind !== "file" || !row.location.path.endsWith(".jsonl"))
      return undefined;
    const { reader, nativeId } = rowReader(deps.readerFactory, row);
    const read = reader.readConversationRows?.bind(reader);
    return read && ((query) => read(nativeId, query));
  };
}

/** Reads what was written in one saved session, where its harness can. */
export function createSessionTextOpen(deps: {
  resolve: ConversationSourceDependencies["resolve"];
  readerFactory: SessionReaderFactory;
}) {
  return async (
    sessionId: string,
    signal: AbortSignal,
  ): Promise<
    ((options: IssueReadOptions) => Promise<IssueTextBatch>) | undefined
  > => {
    const row = await deps.resolve(sessionId, signal);
    if (!row) throw new Error("Session transcript unavailable");
    if (row.location.kind !== "file") return undefined;
    const { reader, nativeId, scope } = rowReader(deps.readerFactory, row);
    if (row.catalogFamily === "antigravity")
      return (options) => readAntigravitySearchText(scope, nativeId, options);
    const read = reader.readIssueTextBatch?.bind(reader);
    return read && ((options) => read(nativeId, options));
  };
}

/** Reuse the app's native readers; never create a second parser or index owner. */
export function createProviderConversationSource(
  deps: ConversationSourceDependencies & {
    readerFactory: SessionReaderFactory;
    metadata?: Pick<SessionMetadataService, "getMetadata">;
    sessionIndexService?: Pick<
      SessionIndexService,
      "getCachedSessionSummary" | "getSessionSummaryWithCache"
    >;
  },
) {
  return createConversationSource({
    ...deps,
    retired(row, message) {
      if (
        row.catalogFamily !== "antigravity" ||
        !row.nativeStorageScope ||
        typeof message.uuid !== "string"
      )
        return false;
      return antigravityRowRetired(
        row.nativeStorageScope,
        row.nativeSessionId ?? row.sessionId,
        message.uuid,
      );
    },
    async readWindow(row, compactions, signal) {
      signal.throwIfAborted();
      if (
        row.location.kind !== "file" ||
        !["claude", "codex", "antigravity", "pi", "grok"].includes(
          row.catalogFamily,
        )
      )
        throw new Error("Unsupported conversation source");
      const { reader, nativeId, scope } = rowReader(deps.readerFactory, row);
      const rewindRecords = deps.metadata?.getMetadata(
        row.sessionId,
      )?.rewindRecords;
      // Codex reads only the compact tail when given an index summary to take
      // head-derived fields from; without one it reads the whole rollout.
      // Same hint as the session detail route (session-detail-routes.ts).
      const index = deps.sessionIndexService;
      const summaryHint =
        row.catalogFamily === "codex" && index
          ? ((await index.getCachedSessionSummary(
              scope,
              row.projectId,
              nativeId,
              reader,
              { acceptAppendedFile: true },
            )) ??
            (await index.getSessionSummaryWithCache(
              scope,
              row.projectId,
              nativeId,
              reader,
            )))
          : null;
      signal.throwIfAborted();
      const loaded = await reader.getSession(
        nativeId,
        row.projectId,
        undefined,
        {
          tailCompactions: compactions,
          includeLateDeliveries: true,
          rewindRecords,
          ...(summaryHint ? { summaryHint } : {}),
        },
      );
      signal.throwIfAborted();
      if (!loaded) throw new Error("Conversation native source unavailable");
      const messages = normalizeSession(loaded, { rewindRecords })
        .messages as Message[];
      const window = selectConversationWindow(
        placeQueuedInputsAtDelivery(messages),
        {
          tailCompactions: compactions,
          maxBytes: MAX_PROJECTION_INPUT_BYTES,
          maxRecords: MAX_PROJECTION_RECORDS,
          signal,
          // What v0 never returns must not push prose out of the window.
          reduce: withoutUnreturnedContent,
        },
      );
      // A provider page cut by bytes left earlier records of the requested
      // scope unread: that is a byte limit, not the compaction scope.
      const byteCut =
        loaded.readWindow?.kind === "log-page" &&
        loaded.readWindow.omittedPrefix &&
        loaded.readWindow.cut === "bytes";
      // Antigravity reports history it could not read (an unreadable log
      // under a live owner's resume point) as an incomplete transcript:
      // whether earlier history exists is then unknown.
      const unread =
        row.catalogFamily === "antigravity" &&
        loaded.transcriptComplete === false;
      return {
        sessionId: row.sessionId,
        activity: "unknown",
        pendingRequests: [],
        ...window,
        ...(loaded.data.provider === "codex" ||
        loaded.data.provider === "codex-oss"
          ? {
              codexCopies: codexSavedCopies(
                loaded.data.session.entries,
                messages,
              ),
            }
          : {}),
        sourceCoverage: {
          ...window.sourceCoverage,
          complete: byteCut
            ? false
            : (loaded.transcriptComplete ?? window.sourceCoverage.complete),
          earlierOutsideScope:
            byteCut || unread
              ? "unknown"
              : loaded.readWindow?.omittedPrefix
                ? "yes"
                : window.sourceCoverage.earlierOutsideScope,
          ...(byteCut
            ? {
                earlierInScope: true,
                limitedBy: [
                  ...new Set([
                    ...(window.sourceCoverage.limitedBy ?? []),
                    "bytes" as const,
                  ]),
                ],
              }
            : {}),
        },
      };
    },
  });
}
