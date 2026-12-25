import type {
  CodexCompactedEntry,
  CodexEventMsgEntry,
  CodexResponseItemEntry,
  CodexSessionEntry,
} from "@yep-anywhere/shared";
import {
  getCodexResponseItemTurnId,
  isRecord,
  mcpAppToolCallFromCodexItem,
} from "@yep-anywhere/shared";
import {
  isCodexCorrelationDebugEnabled,
  logCodexCorrelationDebug,
  summarizeCodexNormalizedMessage,
} from "../codex/correlationDebugLogger.js";
import {
  type CodexToolCallContext,
  isCodexBackgroundProcessOutput,
  isCodexInterruptedToolOutput,
} from "../codex/normalization.js";
import * as instructions from "../codex/instruction-messages.js";
import {
  isCodexCompactionOutput,
  codexCompactionOutputHasCheckpoint,
} from "../codex/compaction-output.js";
import { convertCodexTaskCompleteError } from "../codex/persisted-errors.js";
import * as subagents from "../codex/subagentActivity.js";
import type { Message } from "../supervisor/types.js";
import { getCodexAsyncAgentMessageItem } from "./codex-agent-message-item.js";
import {
  convertCodexCompactedEntry,
  convertCodexEventMsg,
  convertCodexResponseItem,
  getCodexEventPayloadTurnId,
  isCodexExecCommandEndPayload,
} from "./codex-entry-conversion.js";
import {
  type CodexFileLinkBaseState,
  cloneCodexFileLinkBaseState,
  createCodexFileLinkBaseState,
  observeCodexFileLinkBase,
  tagCodexFileLinkBase,
} from "./codex-file-link-base.js";
import {
  attachCodexProviderForkTurnId,
  CODEX_MESSAGE_SOURCE_BYTE_OFFSET,
  getCodexProviderForkTurnId,
  type MessageWithCodexSourceByteOffset,
  tagCodexMessageSourceByteOffset,
} from "./codex-message-identity.js";
import {
  type CodexUserResponseKind,
  classifyCodexUserResponse,
  codexUserMessageEventClientId,
  isCodexUserMessageEventEntry,
  isCodexUserResponseEntry,
} from "./codex-user-turn-provenance.js";

const CODEX_CONTEXT_COMPACTED_DEDUPE_WINDOW_MS = 5000;
const CODEX_NORMALIZATION_SOURCE = Symbol("codexNormalizationSource");

interface CodexNormalizationSource {
  source: object;
  entries: readonly CodexSessionEntry[];
}

type CodexEntriesWithNormalizationSource = CodexSessionEntry[] & {
  [CODEX_NORMALIZATION_SOURCE]?: CodexNormalizationSource;
};

interface CodexConversionState {
  messageIndex: number;
  hasUserMessageEvents: boolean;
  toolCallContexts: Map<string, CodexToolCallContext>;
  toolUseMessages: Map<string, Message>;
  closedToolResultIds: Set<string>;
  openToolUses: Map<string, Message>;
  compactedTimestampMs: number[];
  messagePositions: WeakMap<Message, number>;
  fileLinkBase: CodexFileLinkBaseState;
}

interface CodexMessageCacheEntry {
  length: number;
  firstEntry: CodexSessionEntry | undefined;
  lastEntry: CodexSessionEntry | undefined;
  messages: Message[];
  state: CodexConversionState;
}

const codexMessageCache = new WeakMap<object, CodexMessageCacheEntry>();

/**
 * Preserve one normalization identity across defensive copies of an accepted
 * reader snapshot. Structurally mutated copies stop matching its entry sequence.
 */
export function tagCodexEntriesNormalizationSource(
  entries: CodexSessionEntry[],
  source: object,
  sourceEntries: readonly CodexSessionEntry[],
): CodexSessionEntry[] {
  Object.defineProperty(entries, CODEX_NORMALIZATION_SOURCE, {
    configurable: false,
    enumerable: false,
    value: {
      source,
      entries: sourceEntries,
    } satisfies CodexNormalizationSource,
    writable: false,
  });
  return entries;
}

function getCodexMessageCacheKey(entries: CodexSessionEntry[]): object {
  const tagged = (entries as CodexEntriesWithNormalizationSource)[
    CODEX_NORMALIZATION_SOURCE
  ];
  if (tagged && tagged.entries.length === entries.length) {
    for (let index = 0; index < entries.length; index += 1) {
      if (tagged.entries[index] !== entries[index]) return entries;
    }
    return tagged.source;
  }
  return entries;
}

export function convertCodexEntries(
  entries: CodexSessionEntry[],
  sessionId: string,
  /** Known from entries before these, for a reader that has only a part. */
  hadUserMessageEvents = false,
): Message[] {
  const cacheKey = getCodexMessageCacheKey(entries);
  const cached = codexMessageCache.get(cacheKey);
  const firstEntry = entries[0];
  const lastEntry = entries[entries.length - 1];
  if (
    cached &&
    cached.length === entries.length &&
    cached.firstEntry === firstEntry &&
    cached.lastEntry === lastEntry
  ) {
    return cached.messages;
  }

  const appendStart = cached ? codexAppendStart(cached, entries) : undefined;
  const incremental = appendStart !== undefined && cached !== undefined;
  const appendProjection = incremental
    ? cloneCodexAppendProjection(cached)
    : undefined;
  const messages = appendProjection?.messages ?? [];
  const state =
    appendProjection?.state ??
    createCodexConversionState(entries, hadUserMessageEvents);
  if (incremental && appendStart < cached.length) {
    state.messageIndex -= 1;
  }

  const projection: CodexEntryProjection = {
    entries,
    sessionId,
    messages,
    state,
  };
  for (
    let entryIndex = appendStart ?? 0;
    entryIndex < entries.length;
    entryIndex += 1
  ) {
    projectCodexEntry(projection, entryIndex);
  }

  codexMessageCache.set(cacheKey, {
    length: entries.length,
    firstEntry,
    lastEntry,
    messages,
    state,
  });
  return messages;
}

/** One conversion of `entries`, in order, into `messages`. */
interface CodexEntryProjection {
  readonly entries: CodexSessionEntry[];
  readonly sessionId: string;
  readonly messages: Message[];
  readonly state: CodexConversionState;
}

function projectCodexEntry(
  projection: CodexEntryProjection,
  entryIndex: number,
): void {
  const { entries, state } = projection;
  const entry = entries[entryIndex];
  if (!entry) return;
  observeCodexFileLinkBase(state.fileLinkBase, entry);
  const userResponseKind = isCodexUserResponseEntry(entry)
    ? classifyCodexUserResponse(
        entry,
        entries[entryIndex + 1],
        state.hasUserMessageEvents,
      )
    : undefined;
  const pairedUserEvent =
    isCodexUserMessageEventEntry(entry) &&
    isCodexUserResponseEntry(entries[entryIndex - 1]);

  if (isCodexToolLifecycleBoundary(entry, userResponseKind, pairedUserEvent)) {
    markOpenCodexToolUsesOrphaned(state.openToolUses);
  }

  if (entry.type === "response_item") {
    projectCodexResponseItem(projection, entry, entryIndex, userResponseKind);
  } else if (entry.type === "compacted") {
    projectCodexCompactedEntry(projection, entry);
  } else if (entry.type === "event_msg") {
    projectCodexEventMsg(projection, entry, pairedUserEvent);
  }
}

function projectCodexResponseItem(
  projection: CodexEntryProjection,
  entry: CodexResponseItemEntry,
  entryIndex: number,
  userResponseKind: CodexUserResponseKind | undefined,
): void {
  const { entries, sessionId, state } = projection;
  const nextEntry = entries[entryIndex + 1];
  const clientUserMessageId =
    isCodexUserResponseEntry(entry) && isCodexUserMessageEventEntry(nextEntry)
      ? codexUserMessageEventClientId(nextEntry)
      : undefined;
  const messageIndex = state.messageIndex++;
  // A completed checkpoint owns the summary and pagination identity. Until
  // it arrives, keep marked output inspectable as a collapsed boundary.
  if (
    isCodexCompactionOutput(entry) &&
    codexCompactionOutputHasCheckpoint(entries, entryIndex)
  ) {
    return;
  }
  const converted = convertCodexResponseItem(
    entry,
    messageIndex,
    state.toolCallContexts,
    state.toolUseMessages,
    state.closedToolResultIds,
    userResponseKind,
    clientUserMessageId,
  );
  for (const msg of instructions.codexInstructionMessages(converted)) {
    tagCodexMessageSourceByteOffset(msg, entry);
    tagCodexFileLinkBase(msg, state.fileLinkBase);
    attachCodexProviderForkTurnId(
      msg,
      getCodexResponseItemTurnId(entry.payload),
    );
    if (isCodexCorrelationDebugEnabled()) {
      logCodexDurableMessage(sessionId, msg, {
        entryType: entry.type,
        payloadType: entry.payload.type,
        eventKind: getCodexResponseEventKind(entry.payload),
        callId: getCodexResponsePayloadCallId(entry.payload),
        itemId: getCodexResponsePayloadItemId(entry.payload),
      });
    }
    appendCodexMessage(projection, msg);
  }
}

function projectCodexCompactedEntry(
  projection: CodexEntryProjection,
  entry: CodexCompactedEntry,
): void {
  const msg = convertCodexCompactedEntry(
    entry,
    projection.state.messageIndex++,
  );
  if (!msg) return;
  tagCodexMessageSourceByteOffset(msg, entry);
  if (isCodexCorrelationDebugEnabled()) {
    logCodexDurableMessage(projection.sessionId, msg, {
      entryType: entry.type,
      eventKind: "context_compacted",
    });
  }
  appendCodexMessage(projection, msg);
}

function projectCodexEventMsg(
  projection: CodexEntryProjection,
  entry: CodexEventMsgEntry,
  pairedUserEvent: boolean,
): void {
  const { sessionId, state } = projection;
  attachCodexEventEvidence(entry.payload, state);
  const activity = subagents.persistedSubagentActivity(entry);
  subagents.noteStartedChild(activity, state.toolCallContexts);
  const duplicateContextCompacted = isDuplicateCodexContextCompactedEvent(
    entry,
    state.compactedTimestampMs,
  );
  if (
    !activity &&
    !isCodexEventWithOwnRow(entry, pairedUserEvent, duplicateContextCompacted)
  ) {
    // A duplicate would previously have consumed a normalized message index.
    // Keep that gap so later Codex message IDs remain stable while the
    // duplicate compact boundary stops rendering and paginating.
    if (duplicateContextCompacted) state.messageIndex++;
    return;
  }

  const eventMessageIndex = state.messageIndex;
  // Rows with their own ID must not renumber later positional IDs.
  if (entry.payload.type !== "task_complete" && !activity?.hasOwnId) {
    state.messageIndex++;
  }
  const msg = convertCodexEventMsg(
    entry,
    eventMessageIndex,
    state.toolCallContexts,
    state.toolUseMessages,
    state.closedToolResultIds,
    sessionId,
  );
  const eventMessages = instructions.codexInstructionMessages(msg);
  const taskCompleteError = convertCodexTaskCompleteError(entry, sessionId);
  if (taskCompleteError) {
    eventMessages.push(taskCompleteError);
  }
  for (const eventMessage of eventMessages) {
    tagCodexMessageSourceByteOffset(eventMessage, entry);
    tagCodexFileLinkBase(eventMessage, state.fileLinkBase);
    if (isCodexCorrelationDebugEnabled()) {
      logCodexDurableMessage(sessionId, eventMessage, {
        entryType: entry.type,
        payloadType: entry.payload.type,
        eventKind: entry.payload.type,
        turnId: getCodexEventPayloadTurnId(entry.payload),
        itemId: getCodexEventPayloadItemId(entry.payload),
      });
    }
    appendCodexMessage(projection, eventMessage);
  }
}

/** Attach what an event says about a tool call to that call. */
function attachCodexEventEvidence(
  payload: CodexEventMsgEntry["payload"],
  state: CodexConversionState,
): void {
  attachCodexCodeModeCommandExecution(
    payload,
    state.toolCallContexts,
    state.openToolUses,
  );
  if (payload.type === "patch_apply_end") {
    attachCodexCodeModePatchResult(payload, state.toolCallContexts);
  }
  if (payload.type === "mcp_tool_call_end") {
    attachCodexMcpApp(payload, state.toolUseMessages);
  }
}

/**
 * Ordinary agent/reasoning events duplicate full response items. The
 * canonical completed item is the standalone async-message record.
 */
function isCodexEventWithOwnRow(
  entry: CodexEventMsgEntry,
  pairedUserEvent: boolean,
  duplicateContextCompacted: boolean,
): boolean {
  const { payload } = entry;
  return (
    (isCodexUserMessageEventEntry(entry) && !pairedUserEvent) ||
    getCodexAsyncAgentMessageItem(entry) !== null ||
    payload.type === "task_complete" ||
    payload.type === "turn_aborted" ||
    (payload.type === "context_compacted" && !duplicateContextCompacted) ||
    isCodexExecCommandEndPayload(payload)
  );
}

function appendCodexMessage(
  { messages, state }: CodexEntryProjection,
  message: Message,
): void {
  messages.push(message);
  state.messagePositions.set(message, messages.length - 1);
  observeCodexToolLifecycleMessage(message, state.openToolUses);
}

function logCodexDurableMessage(
  sessionId: string,
  message: Message,
  event: {
    entryType: string;
    payloadType?: string;
    eventKind: string;
    turnId?: string;
    callId?: string;
    itemId?: string;
  },
): void {
  logCodexCorrelationDebug({
    sessionId,
    channel: "jsonl",
    authority: "durable",
    ...event,
    ...summarizeCodexNormalizedMessage(message),
  });
}

function createCodexConversionState(
  entries: readonly CodexSessionEntry[],
  hadUserMessageEvents: boolean,
): CodexConversionState {
  return {
    messageIndex: 0,
    hasUserMessageEvents:
      hadUserMessageEvents ||
      entries.some((entry) => isCodexUserMessageEventEntry(entry)),
    toolCallContexts: new Map(),
    toolUseMessages: new Map(),
    closedToolResultIds: new Set(),
    openToolUses: new Map(),
    compactedTimestampMs: collectCodexCompactedTimestampMs(entries),
    messagePositions: new WeakMap(),
    fileLinkBase: createCodexFileLinkBaseState(),
  };
}

function codexAppendStart(
  cached: CodexMessageCacheEntry,
  entries: readonly CodexSessionEntry[],
): number | undefined {
  if (
    cached.length >= entries.length ||
    cached.firstEntry !== entries[0] ||
    cached.lastEntry !== entries[cached.length - 1]
  ) {
    return undefined;
  }

  for (let index = cached.length; index < entries.length; index += 1) {
    const entry = entries[index];
    if (!entry) continue;
    if (entry.type === "compacted") {
      return undefined;
    }
    if (
      !cached.state.hasUserMessageEvents &&
      isCodexUserMessageEventEntry(entry)
    ) {
      return undefined;
    }
  }

  const previousLast = entries[cached.length - 1];
  const firstAppended = entries[cached.length];
  if (
    cached.state.hasUserMessageEvents &&
    isCodexUserResponseEntry(previousLast) &&
    isCodexUserMessageEventEntry(firstAppended)
  ) {
    return cached.length - 1;
  }
  return cached.length;
}

function cloneCodexAppendProjection(cached: CodexMessageCacheEntry): {
  messages: Message[];
  state: CodexConversionState;
} {
  const messages = cached.messages.slice();
  const messagePositions = new WeakMap<Message, number>();
  const clonedMessages = new Map<Message, Message>();

  const cloneStateMessage = (message: Message): Message => {
    const existing = clonedMessages.get(message);
    if (existing) return existing;
    const position = cached.state.messagePositions.get(message);
    if (position === undefined) {
      throw new Error("Missing Codex normalization state message position");
    }
    const cloned = cloneCodexStateMessage(message);
    messages[position] = cloned;
    messagePositions.set(cloned, position);
    clonedMessages.set(message, cloned);
    return cloned;
  };

  const toolUseMessages = new Map<string, Message>();
  for (const [callId, message] of cached.state.toolUseMessages) {
    toolUseMessages.set(callId, cloneStateMessage(message));
  }
  const openToolUses = new Map<string, Message>();
  for (const [callId, message] of cached.state.openToolUses) {
    openToolUses.set(callId, cloneStateMessage(message));
  }

  const toolCallContexts = new Map<string, CodexToolCallContext>();
  for (const [callId, context] of cached.state.toolCallContexts) {
    const message = toolUseMessages.get(callId);
    const input = message
      ? findCodexToolUseInput(message, callId)
      : cloneCodexToolInput(context.input);
    toolCallContexts.set(callId, { ...context, input });
  }

  return {
    messages,
    state: {
      messageIndex: cached.state.messageIndex,
      hasUserMessageEvents: cached.state.hasUserMessageEvents,
      fileLinkBase: cloneCodexFileLinkBaseState(cached.state.fileLinkBase),
      toolCallContexts,
      toolUseMessages,
      closedToolResultIds: new Set(cached.state.closedToolResultIds),
      openToolUses,
      compactedTimestampMs: cached.state.compactedTimestampMs,
      messagePositions,
    },
  };
}

function cloneCodexStateMessage(message: Message): Message {
  const content = message.message?.content;
  const cloned: Message = {
    ...message,
    ...(message.orphanedToolUseIds
      ? { orphanedToolUseIds: [...message.orphanedToolUseIds] }
      : {}),
    ...(message.message
      ? {
          message: {
            ...message.message,
            ...(Array.isArray(content)
              ? {
                  content: content.map((block) =>
                    block.type === "tool_use"
                      ? { ...block, input: cloneCodexToolInput(block.input) }
                      : block,
                  ),
                }
              : {}),
          },
        }
      : {}),
  };
  const sourceByteOffset = (message as MessageWithCodexSourceByteOffset)[
    CODEX_MESSAGE_SOURCE_BYTE_OFFSET
  ];
  if (sourceByteOffset !== undefined) {
    Object.defineProperty(cloned, CODEX_MESSAGE_SOURCE_BYTE_OFFSET, {
      configurable: false,
      enumerable: false,
      value: sourceByteOffset,
      writable: false,
    });
  }
  attachCodexProviderForkTurnId(cloned, getCodexProviderForkTurnId(message));
  return cloned;
}

function cloneCodexToolInput(input: unknown): unknown {
  return isRecord(input) ? { ...input } : input;
}

function findCodexToolUseInput(message: Message, callId: string): unknown {
  const content = message.message?.content;
  if (!Array.isArray(content)) return undefined;
  return content.find(
    (block) => block.type === "tool_use" && block.id === callId,
  )?.input;
}

/** Native nested executions have their own IDs, not the outer exec call ID.
 * Only associate a single exact command in the same turn with one open Bash
 * call. Ambiguous/missing evidence must not turn arbitrary stdout into status.
 */
/**
 * A completed MCP call records the view its tool declared; attach it to the
 * still-open tool call so replay offers the same view as the live turn. The
 * end event precedes the call's output, which closes the tool call.
 */
function attachCodexMcpApp(
  payload: CodexEventMsgEntry["payload"],
  toolUseMessages: Map<string, Message>,
): void {
  const record = payload as Record<string, unknown>;
  const callId = typeof record.call_id === "string" ? record.call_id : null;
  const invocation =
    record.invocation && typeof record.invocation === "object"
      ? (record.invocation as Record<string, unknown>)
      : null;
  const server =
    typeof invocation?.server === "string" ? invocation.server : null;
  const tool = typeof invocation?.tool === "string" ? invocation.tool : null;
  const message = callId ? toolUseMessages.get(callId) : undefined;
  if (!message || !server || !tool) return;
  const mcpApp = mcpAppToolCallFromCodexItem(
    {
      mcpAppUi: record.mcp_app_ui,
      mcpAppResourceUri: record.mcp_app_resource_uri,
    },
    server,
    tool,
  );
  const content = message.message?.content;
  if (!mcpApp || !Array.isArray(content)) return;
  for (const block of content) {
    if (block.type === "tool_use" && block.id === callId) {
      block._mcpApp = mcpApp;
    }
  }
}

function attachCodexCodeModeCommandExecution(
  payload: CodexEventMsgEntry["payload"],
  contexts: Map<string, CodexToolCallContext>,
  openToolUses: Map<string, Message>,
): void {
  // Without a native parent ID, concurrent tool calls make attribution ambiguous.
  if (openToolUses.size !== 1) return;
  if (payload.type !== "item_completed" || typeof payload.turn_id !== "string")
    return;
  const item = payload.item;
  if (
    !isRecord(item) ||
    item.type !== "CommandExecution" ||
    typeof item.id !== "string" ||
    (item.status !== "completed" && item.status !== "failed") ||
    !Array.isArray(item.parsed_cmd) ||
    item.parsed_cmd.length !== 1
  )
    return;
  const command = item.parsed_cmd[0];
  if (!isRecord(command) || typeof command.cmd !== "string") return;
  if (
    item.exit_code != null &&
    (typeof item.exit_code !== "number" || !Number.isInteger(item.exit_code))
  )
    return;
  const callId = openToolUses.keys().next().value;
  const context = callId ? contexts.get(callId) : undefined;
  if (
    context?.toolName !== "Bash" ||
    context.codeModeTurnId !== payload.turn_id ||
    !isRecord(context.input) ||
    context.input.command !== command.cmd ||
    context.commandExecution === null
  )
    return;
  if (context.commandExecution && context.commandExecution.itemId !== item.id) {
    context.commandExecution = null;
    return;
  }
  context.commandExecution = {
    itemId: item.id,
    status: item.status,
    ...(typeof item.exit_code === "number" ? { exitCode: item.exit_code } : {}),
  };
}

function attachCodexCodeModePatchResult(
  payload: Extract<CodexEventMsgEntry["payload"], { type: "patch_apply_end" }>,
  toolCallContexts: Map<string, CodexToolCallContext>,
): void {
  const candidates = [...toolCallContexts.values()].filter(
    (context) =>
      context.toolName === "Edit" &&
      isRecord(context.input) &&
      typeof context.input._rawPatch === "string" &&
      context.patchApplyResult === undefined,
  );
  if (candidates.length !== 1) return;

  const context = candidates[0];
  if (!context || !isRecord(context.input)) return;
  context.patchApplyResult = {
    success: payload.success,
    ...(payload.stdout ? { stdout: payload.stdout } : {}),
    ...(payload.stderr ? { stderr: payload.stderr } : {}),
  };
  if (payload.changes) {
    context.input.changes = Object.entries(payload.changes).map(
      ([path, change]) =>
        isRecord(change) ? { path, ...change } : { path, change },
    );
  }
}

function isCodexToolLifecycleBoundary(
  entry: CodexSessionEntry,
  userResponseKind: CodexUserResponseKind | undefined,
  pairedUserEvent: boolean,
): boolean {
  if (isCodexUserResponseEntry(entry)) {
    return (
      userResponseKind === "user-authored" ||
      userResponseKind === "legacy-unknown"
    );
  }

  if (entry.type !== "event_msg") {
    return false;
  }

  return (
    (isCodexUserMessageEventEntry(entry) && !pairedUserEvent) ||
    entry.payload.type === "task_started" ||
    entry.payload.type === "task_complete" ||
    entry.payload.type === "turn_aborted" ||
    entry.payload.type === "context_compacted"
  );
}

function collectCodexCompactedTimestampMs(
  entries: readonly CodexSessionEntry[],
): number[] {
  const timestamps: number[] = [];
  for (const entry of entries) {
    if (entry.type !== "compacted") {
      continue;
    }
    const timestampMs = Date.parse(entry.timestamp);
    if (Number.isFinite(timestampMs)) {
      timestamps.push(timestampMs);
    }
  }
  return timestamps;
}

function isDuplicateCodexContextCompactedEvent(
  entry: CodexEventMsgEntry,
  compactedTimestampMs: readonly number[],
): boolean {
  if (entry.payload.type !== "context_compacted") {
    return false;
  }

  const eventTimestampMs = Date.parse(entry.timestamp);
  if (!Number.isFinite(eventTimestampMs)) {
    return false;
  }

  return compactedTimestampMs.some((compactedMs) => {
    return (
      compactedMs <= eventTimestampMs &&
      eventTimestampMs - compactedMs <= CODEX_CONTEXT_COMPACTED_DEDUPE_WINDOW_MS
    );
  });
}

function observeCodexToolLifecycleMessage(
  message: Message,
  openToolUses: Map<string, Message>,
): void {
  const content = message.message?.content;
  if (!Array.isArray(content)) {
    return;
  }

  for (const block of content) {
    if (block.type === "tool_use" && block.id) {
      openToolUses.set(block.id, message);
      continue;
    }
    if (block.type === "tool_result" && block.tool_use_id) {
      if (
        isCodexBackgroundProcessOutput(block.content) ||
        isCodexInterruptedToolOutput(block.content)
      ) {
        continue;
      }
      openToolUses.delete(block.tool_use_id);
    }
  }
}

function markOpenCodexToolUsesOrphaned(
  openToolUses: Map<string, Message>,
): void {
  for (const [toolUseId, message] of openToolUses) {
    const orphaned = new Set(message.orphanedToolUseIds ?? []);
    orphaned.add(toolUseId);
    message.orphanedToolUseIds = Array.from(orphaned);
    openToolUses.delete(toolUseId);
  }
}

function getCodexResponseEventKind(
  payload: CodexResponseItemEntry["payload"],
): string {
  if (payload.type === "message") {
    return payload.role === "assistant" ? "assistant_message" : "user_message";
  }
  return payload.type;
}

function getCodexResponsePayloadCallId(
  payload: CodexResponseItemEntry["payload"],
): string | undefined {
  switch (payload.type) {
    case "function_call":
    case "function_call_output":
      return payload.call_id;
    case "custom_tool_call":
    case "custom_tool_call_output":
    case "web_search_call":
      return typeof payload.call_id === "string"
        ? payload.call_id
        : typeof payload.id === "string"
          ? payload.id
          : undefined;
    default:
      return undefined;
  }
}

function getCodexResponsePayloadItemId(
  payload: CodexResponseItemEntry["payload"],
): string | undefined {
  switch (payload.type) {
    case "function_call":
    case "function_call_output":
      return payload.call_id;
    case "custom_tool_call":
    case "custom_tool_call_output":
    case "web_search_call":
      return typeof payload.id === "string"
        ? payload.id
        : typeof payload.call_id === "string"
          ? payload.call_id
          : undefined;
    default:
      return undefined;
  }
}

function getCodexEventPayloadItemId(
  payload: CodexEventMsgEntry["payload"],
): string | undefined {
  if (payload.type !== "item_completed") {
    return undefined;
  }

  if (!payload.item || typeof payload.item !== "object") {
    return undefined;
  }

  const item = payload.item as { id?: unknown };
  return typeof item.id === "string" ? item.id : undefined;
}
