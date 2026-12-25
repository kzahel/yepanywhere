import type { PaginationInfo } from "../../api/sessionApiTypes";
import type { Message } from "../../types";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import { findMessageIndexById } from "../mergeMessages";
import { parseTimestampMs } from "../messageAge";
import {
  ACTIVE_WINDOW_MIN_BOUNDARY_AGE_MS,
  isActiveWindowCompactBoundary,
  isActiveWindowRealUserTurn,
} from "./activeWindowTrimPolicy";
import type { SessionDetailAction, SessionDetailState } from "./types";
import type { MarkdownAugmentMap } from "../sessionRouteSnapshots";

type TrimLoadedWindowAction = Extract<
  SessionDetailAction,
  { type: "trimLoadedWindow" }
>;

const TOOL_USE_ID_KEYS = new Set([
  "call_id",
  "parentToolUseId",
  "parent_tool_use_id",
  "toolUseId",
  "tool_use_id",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function addNonEmptyString(target: Set<string>, value: unknown): void {
  if (typeof value !== "string") {
    return;
  }
  const trimmed = value.trim();
  if (trimmed) {
    target.add(trimmed);
  }
}

function collectToolUseIds(
  value: unknown,
  toolUseIds: Set<string>,
  seen: Set<object>,
): void {
  if (typeof value !== "object" || value === null || seen.has(value)) {
    return;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      collectToolUseIds(item, toolUseIds, seen);
    }
    return;
  }

  const record = value as Record<string, unknown>;
  if (record.type === "tool_use") {
    addNonEmptyString(toolUseIds, record.id);
  }
  if (isRecord(record.toolUse)) {
    addNonEmptyString(toolUseIds, record.toolUse.id);
  }
  if (isRecord(record.tool_use)) {
    addNonEmptyString(toolUseIds, record.tool_use.id);
  }

  for (const [key, child] of Object.entries(record)) {
    if (TOOL_USE_ID_KEYS.has(key)) {
      addNonEmptyString(toolUseIds, child);
    }
    collectToolUseIds(child, toolUseIds, seen);
  }
}

function pruneMarkdownAugments(
  markdownAugments: MarkdownAugmentMap,
  retainedMessageIds: ReadonlySet<string>,
): MarkdownAugmentMap {
  const entries = Object.entries(markdownAugments).filter(([messageId]) =>
    retainedMessageIds.has(messageId),
  );
  if (entries.length === Object.keys(markdownAugments).length) {
    return markdownAugments;
  }
  return Object.fromEntries(entries);
}

/** Keeps the children of launch calls that are still loaded. */
function pruneToolUseToAgentEntries(
  entries: Array<[string, string]>,
  messages: readonly Message[],
): Array<[string, string]> {
  if (entries.length === 0) return entries;
  const toolUseIds = new Set<string>();
  collectToolUseIds(messages, toolUseIds, new Set());
  const retained = entries.filter(([toolUseId]) => toolUseIds.has(toolUseId));
  return retained.length === entries.length ? entries : retained;
}

function buildTrimmedPagination(
  state: SessionDetailState,
  retainedMessages: readonly Message[],
  action: TrimLoadedWindowAction,
): PaginationInfo {
  const previous = state.pagination;
  let loadedCompactions = 0;
  let loadedUserTurns = 0;
  for (const message of state.messages) {
    if (isActiveWindowCompactBoundary(message)) {
      loadedCompactions += 1;
    }
    if (isActiveWindowRealUserTurn(message)) {
      loadedUserTurns += 1;
    }
  }

  return {
    hasOlderMessages: true,
    totalMessageCount: Math.max(
      previous?.totalMessageCount ?? 0,
      state.messages.length,
    ),
    returnedMessageCount: retainedMessages.length,
    truncatedBeforeMessageId: action.startMessageId,
    totalCompactions: Math.max(
      previous?.totalCompactions ?? 0,
      loadedCompactions,
    ),
    ...(previous?.totalUserTurns !== undefined && {
      totalUserTurns: Math.max(previous.totalUserTurns, loadedUserTurns),
    }),
    truncatedBy: action.reason,
  };
}

export function trimSessionDetailLoadedWindow(
  state: SessionDetailState,
  action: TrimLoadedWindowAction,
): SessionDetailState {
  const startIndex = findMessageIndexById(
    state.messages,
    action.startMessageId,
  );
  if (startIndex <= 0) {
    return state;
  }
  const boundary = state.messages[startIndex];
  if (!boundary) {
    return state;
  }
  const boundaryTimestampMs = parseTimestampMs(boundary.timestamp);
  if (
    boundaryTimestampMs === null ||
    action.nowMs <= boundaryTimestampMs + ACTIVE_WINDOW_MIN_BOUNDARY_AGE_MS
  ) {
    return state;
  }

  const messages = state.messages.slice(startIndex);
  const retainedMessageIds = new Set(
    messages.map(getMessageId).filter((messageId) => messageId.length > 0),
  );

  return {
    ...state,
    messages,
    activeWindowTrimRevision: state.activeWindowTrimRevision + 1,
    pagination: buildTrimmedPagination(state, messages, action),
    markdownAugments: pruneMarkdownAugments(
      state.markdownAugments,
      retainedMessageIds,
    ),
    toolUseToAgentEntries: pruneToolUseToAgentEntries(
      state.toolUseToAgentEntries,
      messages,
    ),
  };
}
