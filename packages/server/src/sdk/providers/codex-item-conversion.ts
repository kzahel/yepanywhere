import { isRemoteCodexFileEnvironment } from "../../sessions/codex-file-link-base.js";
import {
  type McpAppToolCall,
  mcpAppToolCallFromCodexItem,
} from "@yep-anywhere/shared";
import {
  CODEX_TOOL_CORRELATION_FIELD,
  type CodexAsyncUserInputQuestion,
  createCodexToolCorrelation,
  normalizeCodexAsyncUserInputQuestions,
} from "@yep-anywhere/shared";
import {
  isCodexCorrelationDebugEnabled,
  logCodexCorrelationDebug,
  summarizeCodexNormalizedMessage,
} from "../../codex/correlationDebugLogger.js";
import {
  canonicalizeCodexToolName,
  codexToolMessageId,
  type CodexToolCallContext,
  normalizeCodexCommandExecutionOutput,
  normalizeCodexToolInvocation,
  normalizeCodexToolOutputWithContext,
} from "../../codex/normalization.js";
import { codexReasoningText } from "../../codex/reasoning-text.js";
import {
  type CodexSubagentActivity,
  liveLaunchMessages,
  subagentNotice,
} from "../../codex/subagentActivity.js";
import { codexWebSearchBlock } from "../../codex/web-search.js";
import { attachToolResultMediaCandidates } from "../../media/inlineImageData.js";
import type { SDKMessage, TimestampedSDKMessage } from "../types.js";
import type { ThreadItem as CodexThreadItem } from "./codex-protocol/index.js";

export function logSdkCorrelationDebug(
  sessionId: string,
  message: SDKMessage,
  metadata: {
    eventKind?: string;
    turnId?: string;
    itemId?: string;
    callId?: string;
    phase?: string;
    sourceEvent?: string;
    status?: string;
  } = {},
): void {
  if (!isCodexCorrelationDebugEnabled()) return;
  logCodexCorrelationDebug({
    sessionId,
    channel: "sdk",
    authority: "transient",
    ...metadata,
    ...summarizeCodexNormalizedMessage(message),
  });
}

export function withCodexTimestamp<T extends SDKMessage>(
  message: T,
  timestamp = new Date().toISOString(),
): TimestampedSDKMessage<T> {
  if (
    typeof message.timestamp === "string" &&
    message.timestamp.trim().length > 0
  ) {
    return message as TimestampedSDKMessage<T>;
  }
  return {
    ...message,
    timestamp,
  } as TimestampedSDKMessage<T>;
}

interface NormalizedFileChange {
  path: string;
  kind: "add" | "delete" | "update";
  diff?: string;
}

export type NormalizedThreadItem =
  | { id: string; type: "reasoning"; text: string }
  | {
      id: string;
      type: "agent_message";
      text: string;
      delivery?: "async";
      /** The message was written in an environment on another computer. */
      remoteFiles?: true;
      questions?: CodexAsyncUserInputQuestion[];
    }
  | {
      id: string;
      type: "command_execution";
      command: string;
      aggregated_output: string;
      exit_code?: number;
      durationMs?: number;
      status: string;
      cwd?: string;
      commandActions?: unknown[];
    }
  | {
      id: string;
      type: "file_change";
      changes: NormalizedFileChange[];
      status: string;
    }
  | {
      id: string;
      type: "mcp_tool_call";
      server: string;
      tool: string;
      arguments: unknown;
      mcpApp?: McpAppToolCall;
      result?: unknown;
      error?: { message: string };
      status: string;
    }
  | {
      id: string;
      type: "dynamic_tool_call";
      namespace?: string | null;
      tool: string;
      arguments: unknown;
      status: string;
      content_items?: unknown[] | null;
      success?: boolean | null;
    }
  | {
      id: string;
      type: "function_call_output";
      name: string;
      namespace?: string | null;
      output: unknown;
    }
  | { id: string; type: "web_search"; query: string; action: unknown }
  | {
      id: string;
      type: "todo_list";
      items: Array<{ text: string; completed: boolean }>;
    }
  | ({ type: "subagent_activity" } & CodexSubagentActivity)
  | { id: string; type: "context_compaction" }
  | { id: string; type: "error"; message: string }
  | { id: string; type: "image_view"; path: string };

export function normalizeThreadItem(
  item: CodexThreadItem | Record<string, unknown>,
): NormalizedThreadItem | null {
  const itemRecord = item as Record<string, unknown>;
  const id = getOptionalString(itemRecord.id);
  const type = getOptionalString(itemRecord.type);
  if (!id || !type) {
    return null;
  }

  const normalizedType = type.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);

  switch (normalizedType) {
    case "reasoning": {
      const text = getReasoningText(itemRecord);
      if (!text) return null;
      return { id, type: "reasoning", text };
    }

    case "agent_message":
    case "plan":
      return normalizeAgentMessage(id, itemRecord);

    case "function_call_output": {
      const name = getOptionalString(itemRecord.name);
      if (!name) return null;
      return {
        id,
        type: "function_call_output",
        name,
        namespace: getOptionalString(itemRecord.namespace),
        output: itemRecord.output,
      };
    }

    case "command_execution":
      return normalizeCommandExecution(id, itemRecord);

    case "file_change": {
      const changesRaw = Array.isArray(itemRecord.changes)
        ? itemRecord.changes
        : [];
      return {
        id,
        type: "file_change",
        changes: changesRaw.flatMap(normalizeFileChange),
        status: normalizeStatus(itemRecord.status),
      };
    }

    case "mcp_tool_call":
      return normalizeMcpToolCall(id, itemRecord);

    case "dynamic_tool_call": {
      return {
        id,
        type: "dynamic_tool_call",
        namespace: getOptionalString(itemRecord.namespace),
        tool: getOptionalString(itemRecord.tool) ?? "unknown",
        arguments: itemRecord.arguments,
        status: normalizeStatus(itemRecord.status),
        content_items: Array.isArray(itemRecord.contentItems)
          ? itemRecord.contentItems
          : null,
        success:
          typeof itemRecord.success === "boolean" ? itemRecord.success : null,
      };
    }

    case "web_search": {
      return {
        id,
        type: "web_search",
        query: getOptionalString(itemRecord.query) ?? "",
        action: itemRecord.action,
      };
    }

    case "todo_list": {
      const items = Array.isArray(itemRecord.items)
        ? itemRecord.items.flatMap(normalizeTodo)
        : [];
      return {
        id,
        type: "todo_list",
        items,
      };
    }

    case "sub_agent_activity": {
      return {
        id,
        type: "subagent_activity",
        kind: getOptionalString(itemRecord.kind) ?? "",
        childId: getOptionalString(itemRecord.agentThreadId) ?? "",
        path: getOptionalString(itemRecord.agentPath) ?? "",
        model: getOptionalString(itemRecord.model) ?? undefined,
      };
    }

    case "context_compaction":
      return { id, type: "context_compaction" };

    case "image_view": {
      const imagePath = getOptionalString(itemRecord.path) ?? "";
      if (!imagePath) return null;
      return { id, type: "image_view", path: imagePath };
    }

    case "error": {
      const message = getOptionalString(itemRecord.message) ?? "Codex error";
      return {
        id,
        type: "error",
        message,
      };
    }

    default:
      return null;
  }
}

function normalizeAgentMessage(
  id: string,
  item: Record<string, unknown>,
): NormalizedThreadItem {
  const text = getOptionalString(item.text) ?? "";
  const delivery = item.delivery === "async" ? "async" : undefined;
  const questions = delivery
    ? normalizeCodexAsyncUserInputQuestions(item.questions)
    : undefined;
  return {
    id,
    type: "agent_message",
    text,
    ...(delivery ? { delivery } : {}),
    ...(isRemoteCodexFileEnvironment(item.fileEnvironment)
      ? { remoteFiles: true as const }
      : {}),
    ...(questions ? { questions } : {}),
  };
}

function normalizeCommandExecution(
  id: string,
  item: Record<string, unknown>,
): NormalizedThreadItem {
  const commandActions = [item.commandActions, item.command_actions].find(
    Array.isArray,
  );
  const cwd = getOptionalString(item.cwd);
  return {
    id,
    type: "command_execution",
    command: getOptionalString(item.command) ?? "",
    aggregated_output:
      getOptionalString(item.aggregated_output) ??
      getOptionalString(item.aggregatedOutput) ??
      "",
    exit_code:
      getOptionalNumber(item.exit_code) ??
      getOptionalNumber(item.exitCode) ??
      undefined,
    durationMs:
      getOptionalNumber(item.duration_ms) ??
      getOptionalNumber(item.durationMs) ??
      undefined,
    status: normalizeStatus(item.status),
    ...(cwd ? { cwd } : {}),
    ...(commandActions ? { commandActions } : {}),
  };
}

/** One change, or none when it names no path. */
function normalizeFileChange(change: unknown): NormalizedFileChange[] {
  if (!change || typeof change !== "object") return [];
  const record = change as Record<string, unknown>;
  const path = getOptionalString(record.path);
  if (!path) return [];
  const diff = getOptionalString(record.diff) ?? undefined;
  return [
    {
      path,
      kind: normalizeFileChangeKind(record.kind),
      ...(diff ? { diff } : {}),
    },
  ];
}

/** The kind arrives as a name or as an object holding it. */
function normalizeFileChangeKind(raw: unknown): NormalizedFileChange["kind"] {
  const kind =
    raw && typeof raw === "object"
      ? (raw as Record<string, unknown>).type
      : raw;
  return kind === "add" || kind === "delete" ? kind : "update";
}

function normalizeMcpToolCall(
  id: string,
  item: Record<string, unknown>,
): NormalizedThreadItem {
  const errorObj =
    item.error && typeof item.error === "object"
      ? (item.error as Record<string, unknown>)
      : null;
  const errorMessage = getOptionalString(errorObj?.message);
  const server = getOptionalString(item.server) ?? "unknown";
  const tool = getOptionalString(item.tool) ?? "unknown";
  return {
    id,
    type: "mcp_tool_call",
    server,
    tool,
    arguments: item.arguments,
    mcpApp: mcpAppToolCallFromCodexItem(item, server, tool),
    result: item.result,
    error: errorMessage !== null ? { message: errorMessage } : undefined,
    status: normalizeStatus(item.status),
  };
}

/** One to-do, or none when it has no text. */
function normalizeTodo(
  entry: unknown,
): Array<{ text: string; completed: boolean }> {
  if (!entry || typeof entry !== "object") return [];
  const record = entry as Record<string, unknown>;
  const text = getOptionalString(record.text);
  return text ? [{ text, completed: record.completed === true }] : [];
}

function getReasoningText(item: Record<string, unknown>): string {
  const text = getOptionalString(item.text);
  if (text?.trim()) return text;

  return codexReasoningText(item);
}

export function normalizeStatus(status: unknown): string {
  if (typeof status !== "string") return "unknown";
  return status.replace(/[A-Z]/g, (m) => `_${m.toLowerCase()}`);
}

export function buildItemEventKey(turnId: string, itemId: string): string {
  return `${turnId}:${itemId}`;
}

export function buildItemMessageUuid(itemId: string): string {
  return itemId;
}

// Native tool thread items carry Codex's globally-unique call_id as item.id,
// so this uuid aligns directly with the durable response item. A code-mode
// commandExecution instead carries an inner exec-* id while rollout stores
// the outer call_* id; the client reconciles that scoped exception via
// _codexToolCorrelation. See topics/stream-durable-id-dedup.md.
export function buildItemToolUuid(callId: string, toolName = ""): string {
  return codexToolMessageId(callId, toolName);
}

export function buildItemResultUuid(callId: string): string {
  return `${callId}-result`;
}

export function isResultBackedThreadItem(item: NormalizedThreadItem): boolean {
  return (
    item.type === "command_execution" ||
    item.type === "file_change" ||
    item.type === "mcp_tool_call" ||
    item.type === "dynamic_tool_call" ||
    item.type === "image_view"
  );
}

// Thread items whose rendered uuid keys on call_id (item.id) so the streamed
// message matches its durable backfill row. web_search emits a tool_use but is
// not result-backed, so it is not covered by isResultBackedThreadItem.
function isToolBackedThreadItem(item: NormalizedThreadItem): boolean {
  return isResultBackedThreadItem(item) || item.type === "web_search";
}

interface ItemContext {
  sessionId: string;
  turnId: string;
  sourceEvent: "item/started" | "item/completed";
  observedAt: string;
  isComplete: boolean;
  /** Message uuid of the item's own row; its result row adds `-result`. */
  uuid: string;
}

type ItemOf<T extends NormalizedThreadItem["type"]> = Extract<
  NormalizedThreadItem,
  { type: T }
>;

/** Stamp one of an item's messages with its time and log its correlation. */
function itemMessage(
  item: NormalizedThreadItem,
  context: ItemContext,
  fields: Record<string, unknown>,
  debug: {
    eventKind?: string;
    phase?: "started" | "completed";
    callId?: string;
    status?: string;
  } = {},
  mediaCandidates?: Parameters<typeof attachToolResultMediaCandidates>[1],
): SDKMessage {
  const { sessionId, turnId, sourceEvent, observedAt, isComplete } = context;
  const message = withCodexTimestamp(fields as SDKMessage, observedAt);
  attachToolResultMediaCandidates(message, mediaCandidates);
  logSdkCorrelationDebug(sessionId, message, {
    eventKind: item.type,
    turnId,
    itemId: item.id,
    phase: isComplete ? "completed" : "started",
    sourceEvent,
    ...debug,
  });
  return message;
}

function toolUseMessage(
  item: ItemOf<
    | "command_execution"
    | "file_change"
    | "mcp_tool_call"
    | "dynamic_tool_call"
    | "image_view"
  >,
  context: ItemContext,
  block: { name: string; input: unknown } & Record<string, unknown>,
  correlation: Record<string, unknown> = {},
): SDKMessage {
  return itemMessage(
    item,
    context,
    {
      type: "assistant",
      session_id: context.sessionId,
      uuid: context.uuid,
      ...correlation,
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: item.id, ...block }],
      },
    },
    "status" in item ? { callId: item.id, status: item.status } : {},
  );
}

function toolResultMessage(
  item: Parameters<typeof toolUseMessage>[0],
  context: ItemContext,
  block: { content: unknown; is_error?: true },
  extra: {
    correlation?: Record<string, unknown>;
    structured?: unknown;
    mediaCandidates?: Parameters<typeof attachToolResultMediaCandidates>[1];
  } = {},
): SDKMessage {
  return itemMessage(
    item,
    context,
    {
      type: "user",
      session_id: context.sessionId,
      uuid: `${context.uuid}-result`,
      ...extra.correlation,
      message: {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: item.id, ...block }],
      },
      ...(extra.structured !== undefined
        ? { toolUseResult: extra.structured }
        : {}),
    },
    {
      eventKind: "tool_result",
      callId: item.id,
      phase: "completed",
      ...("status" in item ? { status: item.status } : {}),
    },
    extra.mediaCandidates,
  );
}

/** Convert reasoning or assistant text; the item id is the persisted uuid. */
function convertMessageItem(
  item: ItemOf<"reasoning" | "agent_message">,
  context: ItemContext,
): SDKMessage {
  return itemMessage(item, context, {
    type: "assistant",
    session_id: context.sessionId,
    uuid: item.id,
    ...(item.type === "reasoning"
      ? {
          message: {
            role: "assistant",
            content: [{ type: "thinking", thinking: item.text }],
          },
        }
      : {
          // item/started is a live snapshot, not a final message. Otherwise
          // delayed same-id enrichment can overwrite newer streamed text.
          ...(!context.isComplete ? { _isStreaming: true } : {}),
          message: { role: "assistant", content: item.text },
          ...(item.delivery
            ? { codexAgentMessageDelivery: item.delivery }
            : {}),
          ...(item.remoteFiles ? { codexFileLinkBase: null } : {}),
          ...(item.questions ? { codexAsyncQuestions: item.questions } : {}),
        }),
  });
}

function convertFunctionCallOutput(
  item: ItemOf<"function_call_output">,
  context: ItemContext,
): SDKMessage[] {
  if (!context.isComplete) return [];
  const normalized = normalizeCodexToolOutputWithContext(item.output);
  return [
    itemMessage(
      item,
      context,
      {
        type: "system",
        subtype: "tool_output",
        session_id: context.sessionId,
        uuid: context.uuid,
        content: normalized.content,
        codexToolName: item.name,
        ...(item.namespace ? { codexToolNamespace: item.namespace } : {}),
        ...(normalized.structured !== undefined
          ? { toolUseResult: normalized.structured }
          : {}),
      },
      { eventKind: "tool_result" },
      normalized.mediaCandidates,
    ),
  ];
}

function convertCommandExecution(
  item: ItemOf<"command_execution">,
  context: ItemContext,
): SDKMessage[] {
  const correlationStartedAt =
    item.durationMs !== undefined
      ? new Date(
          Date.parse(context.observedAt) - Math.max(0, item.durationMs),
        ).toISOString()
      : context.observedAt;
  const correlation = () => ({
    [CODEX_TOOL_CORRELATION_FIELD]: createCodexToolCorrelation(
      "command_execution",
      context.turnId,
      item.id,
      correlationStartedAt,
    ),
  });
  const invocation = normalizeCodexToolInvocation("Bash", {
    command: item.command,
    ...(item.cwd ? { cwd: item.cwd } : {}),
  });
  const messages = [
    toolUseMessage(
      item,
      context,
      {
        name: invocation.toolName,
        input: invocation.input,
        ...(invocation.displayActions
          ? { _displayActions: invocation.displayActions }
          : {}),
      },
      correlation(),
    ),
  ];
  if (!context.isComplete || item.status === "in_progress") return messages;

  const toolContext: CodexToolCallContext = {
    toolName: invocation.toolName,
    input: invocation.input,
    readShellInfo: invocation.readShellInfo,
    writeShellInfo: invocation.writeShellInfo,
  };
  const result = normalizeCodexCommandExecutionOutput(
    {
      aggregatedOutput: item.aggregated_output,
      exitCode: item.exit_code,
      status: item.status,
    },
    toolContext,
  );
  messages.push(
    toolResultMessage(
      item,
      context,
      {
        content: result.content,
        ...(result.isError ? { is_error: true } : {}),
      },
      { correlation: correlation(), structured: result.structured },
    ),
  );
  return messages;
}

function convertFileChange(
  item: ItemOf<"file_change">,
  context: ItemContext,
): SDKMessage[] {
  const singlePath =
    item.changes.length === 1 ? item.changes[0]?.path : undefined;
  const messages = [
    toolUseMessage(item, context, {
      name: "Edit",
      input: {
        changes: item.changes,
        ...(singlePath ? { file_path: singlePath } : {}),
      },
    }),
  ];
  if (!context.isComplete) return messages;

  const outcome =
    item.status === "completed"
      ? "applied"
      : item.status === "declined"
        ? "declined"
        : "failed";
  const summary = item.changes.map((c) => `${c.kind}: ${c.path}`).join("\n");
  messages.push(
    toolResultMessage(item, context, {
      ...(item.status !== "completed" ? { is_error: true } : {}),
      content: `File changes ${outcome}:\n${summary}`,
    }),
  );
  return messages;
}

function convertMcpToolCall(
  item: ItemOf<"mcp_tool_call">,
  context: ItemContext,
): SDKMessage[] {
  const messages = [
    toolUseMessage(item, context, {
      name: `${item.server}:${item.tool}`,
      input: item.arguments,
      ...(item.mcpApp ? { _mcpApp: item.mcpApp } : {}),
    }),
  ];
  if (context.isComplete && item.status !== "in_progress")
    messages.push(
      toolResultMessage(item, context, {
        content:
          item.status === "completed"
            ? JSON.stringify(item.result)
            : item.error?.message || "MCP tool call failed",
      }),
    );
  return messages;
}

function convertDynamicToolCall(
  item: ItemOf<"dynamic_tool_call">,
  context: ItemContext,
): SDKMessage[] {
  const messages = [
    toolUseMessage(item, context, {
      name: item.namespace
        ? `${item.namespace}:${item.tool}`
        : canonicalizeCodexToolName(item.tool),
      input: item.arguments,
    }),
  ];
  if (!context.isComplete || item.status === "in_progress") return messages;

  const isError = item.success === false || item.status === "failed";
  const normalized = normalizeCodexToolOutputWithContext(item.content_items);
  messages.push(
    toolResultMessage(
      item,
      context,
      {
        content: normalized.content,
        ...(isError ? { is_error: true } : {}),
      },
      { mediaCandidates: normalized.mediaCandidates },
    ),
  );
  return messages;
}

function convertSubagentActivity(
  item: ItemOf<"subagent_activity">,
  context: ItemContext,
): SDKMessage[] {
  const notice = subagentNotice(item, context.turnId);
  const messages =
    item.kind === "started"
      ? liveLaunchMessages(item, context.isComplete)
      : notice
        ? [notice]
        : [];
  return messages.map((fields) =>
    itemMessage(item, context, { ...fields, session_id: context.sessionId }),
  );
}

/** An image view is shown as a ViewImage call and its result. */
function convertImageView(
  item: ItemOf<"image_view">,
  context: ItemContext,
): SDKMessage[] {
  const correlation = () => ({
    [CODEX_TOOL_CORRELATION_FIELD]: createCodexToolCorrelation(
      "image_view",
      context.turnId,
      item.id,
    ),
  });
  const messages = [
    toolUseMessage(
      item,
      context,
      { name: "ViewImage", input: { path: item.path } },
      correlation(),
    ),
  ];
  if (context.isComplete)
    messages.push(
      toolResultMessage(
        item,
        context,
        { content: `Viewed image: ${item.path}` },
        {
          correlation: correlation(),
          mediaCandidates: [{ originalPath: item.path }],
        },
      ),
    );
  return messages;
}

// Native tool items key the uuid on call_id (item.id). Nested code-mode
// commands and image views temporarily key on their inner item id and
// carry correlation metadata for adoption of the outer durable call_* id.
// Message/reasoning item ids are the provider ids persisted in rollout.
function threadItemUuid(item: NormalizedThreadItem, turnId: string): string {
  if (isToolBackedThreadItem(item))
    return buildItemToolUuid(
      item.id,
      item.type === "dynamic_tool_call" ? item.tool : "",
    );
  return item.type === "agent_message" ||
    item.type === "reasoning" ||
    item.type === "function_call_output"
    ? item.id
    : `${item.id}-${turnId}`;
}

/**
 * Convert a normalized thread item to SDKMessage(s).
 */
export function convertItemToSDKMessages(
  item: NormalizedThreadItem,
  sessionId: string,
  turnId: string,
  sourceEvent: "item/started" | "item/completed",
): SDKMessage[] {
  const isComplete = sourceEvent === "item/completed";
  const uuid = threadItemUuid(item, turnId);
  const context: ItemContext = {
    sessionId,
    turnId,
    sourceEvent,
    observedAt: new Date().toISOString(),
    isComplete,
    uuid,
  };

  switch (item.type) {
    case "reasoning":
    case "agent_message":
      return [convertMessageItem(item, context)];

    case "function_call_output":
      return convertFunctionCallOutput(item, context);

    case "command_execution":
      return convertCommandExecution(item, context);

    case "file_change":
      return convertFileChange(item, context);

    case "mcp_tool_call":
      return convertMcpToolCall(item, context);

    case "dynamic_tool_call":
      return convertDynamicToolCall(item, context);

    case "web_search":
      return [
        itemMessage(
          item,
          context,
          {
            type: "assistant",
            session_id: sessionId,
            uuid,
            message: {
              role: "assistant",
              content: [codexWebSearchBlock(item, isComplete)],
            },
          },
          { callId: item.id },
        ),
      ];

    case "todo_list":
      return [
        itemMessage(item, context, {
          type: "system",
          subtype: "todo_list",
          session_id: sessionId,
          uuid,
          items: item.items,
        }),
      ];

    case "subagent_activity":
      return convertSubagentActivity(item, context);

    case "context_compaction":
      return [
        itemMessage(item, context, {
          type: "system",
          subtype: isComplete ? "compact_boundary" : "status",
          session_id: sessionId,
          uuid,
          ...(isComplete
            ? { content: "Context compacted" }
            : { status: "compacting", content: "Compacting context..." }),
        }),
      ];

    case "image_view":
      return convertImageView(item, context);

    case "error":
      return [
        itemMessage(item, context, {
          type: "error",
          session_id: sessionId,
          uuid,
          error: item.message,
        }),
      ];

    default:
      return [];
  }
}

export function getOptionalString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function getOptionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
