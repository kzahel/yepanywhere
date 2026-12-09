import type { NonHumanUserTurn, UrlProjectId } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { SDKMessage, UserMessage } from "../sdk/types.js";
import type { EventBus } from "../watcher/EventBus.js";
import type { ProcessEvent } from "./types.js";

export type NonHumanUserTurnProcessEvent = Extract<
  ProcessEvent,
  { type: "non-human-user-turn" | "non-human-user-turn-id-resolved" }
>;

export function buildNonHumanUserTurn(
  sessionId: string,
  message: UserMessage,
  uuid: string,
  hidden: boolean,
): NonHumanUserTurn | undefined {
  const sourceSessionId = message.metadata?.sourceSessionId;
  if (!sourceSessionId || sourceSessionId === sessionId || hidden) {
    return undefined;
  }
  return {
    messageId: uuid,
    sourceSessionId,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Extract a provider-verified durable user message ID distinct from the
 * queued/live input UUID so persisted turn receipts survive reload.
 */
export function extractDurableUserTurnIdentity(
  message: SDKMessage,
): { inputMessageId: string; durableMessageId: string } | undefined {
  if (
    message.type !== "user" ||
    typeof message.uuid !== "string" ||
    !message.uuid ||
    typeof message.durableMessageId !== "string" ||
    !message.durableMessageId ||
    message.durableMessageId === message.uuid
  ) {
    return undefined;
  }
  return {
    inputMessageId: message.uuid,
    durableMessageId: message.durableMessageId,
  };
}

/**
 * Merge newly discovered `inputMessageIds` onto an already-buffered user echo
 * so late-joining SSE replay clients inherit verified durable ID aliases.
 */
export function mergeBufferedUserInputIds(
  buckets: ReadonlyArray<readonly SDKMessage[]>,
  message: SDKMessage,
): boolean {
  if (!message.uuid) return false;
  const incomingIds = Array.isArray(message.inputMessageIds)
    ? message.inputMessageIds.filter(
        (id): id is string => typeof id === "string" && id.length > 0,
      )
    : [];
  let matched = false;
  for (const bucket of buckets) {
    for (const existing of bucket) {
      if (existing.uuid !== message.uuid) continue;
      matched = true;
      if (incomingIds.length === 0) continue;
      const existingIds = Array.isArray(existing.inputMessageIds)
        ? existing.inputMessageIds.filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          )
        : [];
      const merged = [...new Set([...existingIds, ...incomingIds])];
      if (merged.length > existingIds.length) {
        existing.inputMessageIds = merged;
      }
    }
  }
  return matched;
}

export function observeProviderUserTurn(
  message: SDKMessage,
  buckets: ReadonlyArray<readonly SDKMessage[]>,
  activeSteerEchoes: Map<string, SDKMessage>,
): {
  isDuplicateUserEcho: boolean;
  resolvedTurnId?: { inputMessageId: string; durableMessageId: string };
} {
  if (activeSteerEchoes.size > 0) {
    if (message.uuid) activeSteerEchoes.delete(message.uuid);
    for (const id of Array.isArray(message.inputMessageIds)
      ? message.inputMessageIds
      : [])
      if (typeof id === "string") activeSteerEchoes.delete(id);
  }
  return {
    isDuplicateUserEcho: mergeBufferedUserInputIds(buckets, message),
    resolvedTurnId: extractDurableUserTurnIdentity(message),
  };
}

/**
 * Persist and broadcast non-human user-turn receipts and durable-ID upgrades
 * emitted by a supervised provider process.
 */
export function handleNonHumanUserTurnEvent(
  deps: {
    sessionMetadataService?: SessionMetadataService;
    eventBus?: EventBus;
  },
  process: { sessionId: string; projectId: UrlProjectId },
  event: NonHumanUserTurnProcessEvent,
): void {
  const emitMetadataChanged = () => {
    deps.eventBus?.emit({
      type: "session-metadata-changed",
      sessionId: process.sessionId,
      projectId: process.projectId,
      nonHumanUserTurn:
        deps.sessionMetadataService?.getPendingNonHumanUserTurn(
          process.sessionId,
        ) ?? null,
      timestamp: new Date().toISOString(),
    });
  };
  if (event.type === "non-human-user-turn") {
    void deps.sessionMetadataService
      ?.recordNonHumanUserTurn(process.sessionId, event.turn)
      .then(emitMetadataChanged)
      .catch((error) => {
        getLogger().error(
          { err: error, sessionId: process.sessionId },
          "Failed to persist non-human user turn",
        );
      });
    return;
  }
  void deps.sessionMetadataService
    ?.resolveNonHumanUserTurnMessageId(
      process.sessionId,
      event.inputMessageId,
      event.durableMessageId,
    )
    .then((resolved) => {
      if (resolved) emitMetadataChanged();
    })
    .catch((error) => {
      getLogger().error(
        { err: error, sessionId: process.sessionId },
        "Failed to resolve non-human user turn message id",
      );
    });
}
