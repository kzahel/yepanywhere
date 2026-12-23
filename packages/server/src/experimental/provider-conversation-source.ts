import { basename, dirname } from "node:path";
import {
  nativeSessionRef,
  parseNativeSessionId,
  type ProviderName,
} from "@yep-anywhere/shared";
import type { SessionIndexService } from "../indexes/SessionIndexService.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { SessionReaderFactory } from "../sessions/types.js";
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
import { placeQueuedInputsAtDelivery } from "./live-rows.js";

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
        !["claude", "codex", "antigravity", "pi"].includes(row.catalogFamily)
      )
        throw new Error("Unsupported conversation source");
      const nativeId = row.nativeSessionId ?? row.sessionId;
      const scope =
        row.nativeStorageScope ??
        (row.catalogFamily === "claude"
          ? dirname(row.location.path)
          : undefined);
      if (!scope) throw new Error("Conversation native scope unavailable");
      const provider = (row.provider ?? row.catalogFamily) as ProviderName;
      const reader = deps.readerFactory(
        {
          id: row.projectId,
          path: row.projectPath,
          name: basename(row.projectPath),
          provider,
          sessionDir: scope,
          sessionCount: 0,
          activeOwnedCount: 0,
          activeExternalCount: 0,
          lastActivity: row.updatedAt,
        },
        nativeSessionRef(
          row.catalogFamily,
          scope,
          parseNativeSessionId(nativeId),
        ),
      );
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
