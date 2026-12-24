import type {
  CodexCompactedEntry,
  CodexCustomToolCallPayload,
  CodexEventMsgEntry,
  CodexFunctionCallPayload,
  CodexMessagePayload,
  CodexReasoningPayload,
  CodexResponseItemEntry,
  CodexUserTurnMessageProvenance,
  CodexWebSearchCallPayload,
} from "@yep-anywhere/shared";
import {
  CODEX_TOOL_CORRELATION_FIELD,
  createCodexToolCorrelation,
  getCodexResponseItemTurnId,
  isRecord,
} from "@yep-anywhere/shared";
import {
  type CodexToolCallContext,
  canonicalizeCodexToolName,
  codexToolMessageId,
  isCodexBackgroundProcessOutput,
  isCodexInterruptedToolOutput,
  normalizeCodexCommandExecutionOutput,
  normalizeCodexCustomToolInvocation,
  normalizeCodexToolInvocation,
  normalizeCodexToolOutputWithContext,
  parseCodexToolArguments,
} from "../codex/normalization.js";
import * as instructions from "../codex/instruction-messages.js";
import { abortedTurnRow } from "../codex/turn-interruption.js";
import { isCodexCompactionOutput } from "../codex/compaction-output.js";
import { codexReasoningText } from "../codex/reasoning-text.js";
import * as subagents from "../codex/subagentActivity.js";
import { codexWebSearchBlock } from "../codex/web-search.js";
import { attachToolResultMediaCandidates } from "../media/inlineImageData.js";
import type { ContentBlock, Message } from "../supervisor/types.js";
import { getCodexAsyncAgentMessageItem } from "./codex-agent-message-item.js";
import { codexEntryPosition } from "./codex-message-identity.js";
import {
  type CodexUserResponseKind,
  codexUserMessageEventClientId,
  codexUserMessageEventItemId,
  codexUserMessageEventText,
  isCodexUserMessageEventEntry,
} from "./codex-user-turn-provenance.js";

interface CodexToolUseConversion {
  callId: string;
  message: Message;
  context: CodexToolCallContext;
}

export function getCodexEventPayloadTurnId(
  payload: CodexEventMsgEntry["payload"],
): string | undefined {
  return "turn_id" in payload && typeof payload.turn_id === "string"
    ? payload.turn_id
    : undefined;
}

// Derive the durable message uuid for a Codex response item. Calls and outputs
// key on the globally-unique call_id. Native live tool items share that id;
// nested code-mode commandExecution items do not, so their scoped client
// reconciliation adopts this durable identity. Messages and reasoning use the
// persisted response-item id. A paired user turn prefers the client id that
// Codex persisted from turn/start or turn/steer.
function codexDurableResponseItemUuid(
  payload: CodexResponseItemEntry["payload"],
  positionalUuid: string,
  clientUserMessageId?: string,
): string {
  switch (payload.type) {
    case "message":
      return clientUserMessageId || payload.id || positionalUuid;
    case "reasoning":
      return payload.id || positionalUuid;
    case "function_call":
      return payload.call_id;
    case "function_call_output":
      return payload.call_id
        ? `${payload.call_id}-result`
        : payload.id || positionalUuid;
    case "custom_tool_call":
    case "web_search_call":
      return payload.call_id ?? payload.id ?? positionalUuid;
    case "custom_tool_call_output":
      return payload.call_id ? `${payload.call_id}-result` : positionalUuid;
    default:
      return positionalUuid;
  }
}

export function convertCodexResponseItem(
  entry: CodexResponseItemEntry,
  index: number,
  toolCallContexts: Map<string, CodexToolCallContext>,
  toolUseMessages: Map<string, Message>,
  closedToolResultIds: Set<string>,
  userResponseKind?: CodexUserResponseKind,
  clientUserMessageId?: string,
): Message | Message[] | null {
  const payload = entry.payload;
  const positionalUuid = `codex-${codexEntryPosition(entry, index)}-${entry.timestamp}`;
  const uuid = codexDurableResponseItemUuid(
    payload,
    positionalUuid,
    clientUserMessageId,
  );

  switch (payload.type) {
    case "message":
      if (isCodexCompactionOutput(entry)) {
        return {
          uuid,
          type: "system",
          subtype: "compact_boundary",
          content: "Context compacted",
          compactSummaryText: payload.content
            .map((block) => ("text" in block ? block.text : ""))
            .join(""),
          timestamp: entry.timestamp,
        };
      }
      if (payload.role === "developer") {
        return instructions.developerMessages(payload, uuid, entry.timestamp);
      }
      if (
        userResponseKind === "hidden-provider-context" ||
        userResponseKind === "visible-provider-context"
      ) {
        return null;
      }
      return convertCodexMessagePayload(
        payload,
        uuid,
        entry.timestamp,
        userResponseKind === "user-authored"
          ? "paired"
          : userResponseKind === "legacy-unknown"
            ? "legacy-response"
            : undefined,
      );

    case "reasoning":
      return convertCodexReasoningPayload(payload, uuid, entry.timestamp);

    case "function_call": {
      const converted = convertCodexFunctionCallPayload(
        payload,
        uuid,
        entry.timestamp,
      );
      toolCallContexts.set(converted.callId, converted.context);
      const turnId = getCodexResponseItemTurnId(payload);
      const message = turnId
        ? {
            ...converted.message,
            [CODEX_TOOL_CORRELATION_FIELD]: createCodexToolCorrelation(
              "function_call",
              turnId,
              converted.callId,
            ),
          }
        : converted.message;
      toolUseMessages.set(converted.callId, message);
      return message;
    }

    case "function_call_output": {
      if (!payload.call_id) {
        return convertStandaloneCodexToolOutputPayload(
          payload.name,
          payload.namespace,
          payload.output,
          uuid,
          entry.timestamp,
        );
      }
      if (closedToolResultIds.has(payload.call_id)) {
        return null;
      }
      const message = convertCodexToolCallOutputPayload(
        payload.call_id,
        payload.output,
        uuid,
        entry.timestamp,
        toolCallContexts.get(payload.call_id),
      );
      if (
        !isCodexBackgroundProcessOutput(payload.output) &&
        !isCodexInterruptedToolOutput(payload.output)
      ) {
        toolCallContexts.delete(payload.call_id);
        toolUseMessages.delete(payload.call_id);
        closedToolResultIds.add(payload.call_id);
      }
      const turnId = getCodexResponseItemTurnId(payload);
      return turnId
        ? {
            ...message,
            [CODEX_TOOL_CORRELATION_FIELD]: createCodexToolCorrelation(
              "function_call",
              turnId,
              payload.call_id,
            ),
          }
        : message;
    }

    case "custom_tool_call": {
      const converted = convertCodexCustomToolCallPayload(
        payload,
        uuid,
        entry.timestamp,
      );
      toolCallContexts.set(converted.callId, converted.context);
      toolUseMessages.set(converted.callId, converted.message);
      return converted.message;
    }

    case "custom_tool_call_output": {
      const customCallId = payload.call_id ?? `${uuid}-custom-tool-result`;
      if (closedToolResultIds.has(customCallId)) {
        return null;
      }
      const message = convertCodexToolCallOutputPayload(
        customCallId,
        payload.output,
        uuid,
        entry.timestamp,
        toolCallContexts.get(customCallId),
      );
      if (
        !isCodexBackgroundProcessOutput(payload.output) &&
        !isCodexInterruptedToolOutput(payload.output)
      ) {
        toolCallContexts.delete(customCallId);
        toolUseMessages.delete(customCallId);
        closedToolResultIds.add(customCallId);
      }
      const turnId = getCodexResponseItemTurnId(payload);
      return turnId
        ? {
            ...message,
            [CODEX_TOOL_CORRELATION_FIELD]: createCodexToolCorrelation(
              "custom_tool_call",
              turnId,
              customCallId,
            ),
          }
        : message;
    }

    case "web_search_call":
      return convertCodexWebSearchCallPayload(payload, uuid, entry.timestamp);

    case "ghost_snapshot":
      return null;

    default:
      return null;
  }
}

function convertCodexMessagePayload(
  payload: CodexMessagePayload,
  uuid: string,
  timestamp: string,
  userTurnProvenance?: Exclude<CodexUserTurnMessageProvenance, "event-only">,
): Message {
  const content: ContentBlock[] = [];

  const fullText = instructions.codexMessageText(payload);
  if (fullText.trim()) {
    content.push({
      type: "text",
      text: fullText,
    });
  }

  for (const block of payload.content) {
    if (block.type !== "input_image") continue;
    content.push(normalizeCodexInputImageBlock(block));
  }

  if (content.length === 0) {
    return {
      uuid,
      type: payload.role,
      message: {
        role: payload.role,
        content: [],
      },
      ...(userTurnProvenance && {
        codexUserTurnProvenance: userTurnProvenance,
      }),
      timestamp,
    };
  }

  return {
    uuid,
    type: payload.role,
    message: {
      role: payload.role,
      content,
    },
    ...(userTurnProvenance && {
      codexUserTurnProvenance: userTurnProvenance,
    }),
    timestamp,
  };
}

function convertCodexReasoningPayload(
  payload: CodexReasoningPayload,
  uuid: string,
  timestamp: string,
): Message | null {
  const thinking = codexReasoningText(payload);
  if (!thinking) return null;
  return {
    uuid,
    type: "assistant",
    message: { role: "assistant", content: [{ type: "thinking", thinking }] },
    timestamp,
  };
}

type CodexInputImageBlock = Extract<
  CodexMessagePayload["content"][number],
  { type: "input_image" }
>;

function normalizeCodexInputImageBlock(
  block: CodexInputImageBlock,
): ContentBlock {
  const normalized: ContentBlock = { type: "input_image" };

  const filePath =
    typeof block.file_path === "string" ? block.file_path.trim() : "";
  if (filePath) {
    normalized.file_path = filePath;
  }

  const mimeType = resolveCodexInputImageMimeType(block);
  if (mimeType) {
    normalized.mime_type = mimeType;
  }

  const imageUrl =
    typeof block.image_url === "string" ? block.image_url.trim() : "";
  if (imageUrl && !isDataUrl(imageUrl)) {
    normalized.image_url = imageUrl;
  }

  return normalized;
}

function resolveCodexInputImageMimeType(
  block: CodexInputImageBlock,
): string | undefined {
  const explicitMime =
    typeof block.mime_type === "string" ? block.mime_type.trim() : "";
  if (explicitMime) {
    return explicitMime;
  }

  if (typeof block.image_url !== "string") {
    return undefined;
  }

  const dataUrlMime = parseDataUrlMimeType(block.image_url);
  return dataUrlMime || undefined;
}

function isDataUrl(value: string): boolean {
  return value.startsWith("data:");
}

function parseDataUrlMimeType(dataUrl: string): string | null {
  const match = /^data:([^;,]+)[;,]/i.exec(dataUrl);
  return match?.[1] ?? null;
}

function convertCodexFunctionCallPayload(
  payload: CodexFunctionCallPayload,
  uuid: string,
  timestamp: string,
): CodexToolUseConversion {
  const rawToolName = payload.name;
  const canonicalToolName = canonicalizeCodexToolName(rawToolName);
  const parsedInput = parseCodexToolArguments(payload.arguments);
  const normalizedInvocation = normalizeCodexToolInvocation(
    canonicalToolName,
    parsedInput,
  );

  const content: ContentBlock[] = [
    {
      type: "tool_use",
      id: payload.call_id,
      name: normalizedInvocation.toolName,
      input: normalizedInvocation.input,
      ...(normalizedInvocation.displayActions
        ? { _displayActions: normalizedInvocation.displayActions }
        : {}),
    },
  ];

  const message: Message = {
    uuid: codexToolMessageId(uuid, rawToolName),
    type: "assistant",
    message: {
      role: "assistant",
      content,
    },
    codexToolName: rawToolName,
    timestamp,
  };

  return {
    callId: payload.call_id,
    message,
    context: {
      toolName: normalizedInvocation.toolName,
      input: normalizedInvocation.input,
      readShellInfo: normalizedInvocation.readShellInfo,
      writeShellInfo: normalizedInvocation.writeShellInfo,
    },
  };
}

function convertCodexCustomToolCallPayload(
  payload: CodexCustomToolCallPayload,
  uuid: string,
  timestamp: string,
): CodexToolUseConversion {
  const callId = payload.call_id ?? payload.id ?? `${uuid}-custom-tool`;
  const rawToolName = payload.name ?? "custom_tool_call";
  const rawInput =
    payload.input !== undefined
      ? payload.input
      : parseCodexToolArguments(payload.arguments);
  const normalizedInvocation = normalizeCodexCustomToolInvocation(
    rawToolName,
    rawInput,
  );
  const turnId = getCodexResponseItemTurnId(payload);

  const content: ContentBlock[] = [
    {
      type: "tool_use",
      id: callId,
      name: normalizedInvocation.toolName,
      input: normalizedInvocation.input,
      ...(normalizedInvocation.displayActions
        ? { _displayActions: normalizedInvocation.displayActions }
        : {}),
    },
  ];

  const message: Message = {
    uuid,
    type: "assistant",
    message: {
      role: "assistant",
      content,
    },
    codexToolName: rawToolName,
    ...(turnId
      ? {
          [CODEX_TOOL_CORRELATION_FIELD]: createCodexToolCorrelation(
            "custom_tool_call",
            turnId,
            callId,
          ),
        }
      : {}),
    timestamp,
  };

  return {
    callId,
    message,
    context: {
      toolName: normalizedInvocation.toolName,
      input: normalizedInvocation.input,
      ...(rawToolName === "exec" && turnId ? { codeModeTurnId: turnId } : {}),
      readShellInfo: normalizedInvocation.readShellInfo,
      writeShellInfo: normalizedInvocation.writeShellInfo,
    },
  };
}

function convertCodexWebSearchCallPayload(
  payload: CodexWebSearchCallPayload,
  uuid: string,
  timestamp: string,
): Message {
  const callId = payload.call_id ?? payload.id ?? `${uuid}-web-search`;
  const rawToolName = payload.name ?? payload.type;
  const toolName = canonicalizeCodexToolName(rawToolName);

  const parsedArguments = parseCodexToolArguments(payload.arguments);
  const input = isRecord(payload.input)
    ? payload.input
    : isRecord(parsedArguments)
      ? parsedArguments
      : undefined;
  const content = [
    codexWebSearchBlock(
      {
        id: callId,
        name: toolName,
        action: input?.action ?? payload.action,
        query: input?.query ?? payload.query,
      },
      payload.status === "completed",
    ),
  ];

  return {
    uuid,
    type: "assistant",
    message: {
      role: "assistant",
      content,
    },
    codexToolName: rawToolName,
    timestamp,
  };
}

function convertCodexToolCallOutputPayload(
  callId: string,
  output: unknown,
  uuid: string,
  timestamp: string,
  context?: CodexToolCallContext,
): Message {
  const normalized = normalizeCodexToolOutputWithContext(output, context);
  const content = normalized.content;
  const structured = normalized.structured;
  const isError = normalized.isError;

  const toolResult: ContentBlock = {
    type: "tool_result",
    tool_use_id: callId,
    content,
    ...(isError && { is_error: true }),
  };

  const message: Message = {
    uuid,
    type: "user",
    message: {
      role: "user",
      content: [toolResult],
    },
    ...(structured !== undefined && {
      toolUseResult: structured,
    }),
    timestamp,
  };
  attachToolResultMediaCandidates(message, normalized.mediaCandidates);
  return message;
}

function convertStandaloneCodexToolOutputPayload(
  name: string | undefined,
  namespace: string | undefined,
  output: unknown,
  uuid: string,
  timestamp: string,
): Message {
  const normalized = normalizeCodexToolOutputWithContext(output);
  const message: Message = {
    uuid,
    type: "system",
    subtype: "tool_output",
    content: normalized.content,
    ...(name ? { codexToolName: name } : {}),
    ...(namespace ? { codexToolNamespace: namespace } : {}),
    ...(normalized.structured !== undefined
      ? { toolUseResult: normalized.structured }
      : {}),
    timestamp,
  };
  attachToolResultMediaCandidates(message, normalized.mediaCandidates);
  return message;
}

function getStringField(
  record: Record<string, unknown>,
  field: string,
): string | undefined {
  const value = record[field];
  return typeof value === "string" ? value : undefined;
}

function getNumberField(
  record: Record<string, unknown>,
  field: string,
): number | undefined {
  const value = record[field];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function isCodexExecCommandEndPayload(
  payload: unknown,
): payload is Record<string, unknown> & {
  type: "exec_command_end";
  call_id: string;
} {
  return (
    isRecord(payload) &&
    payload.type === "exec_command_end" &&
    typeof payload.call_id === "string"
  );
}

function convertCodexExecCommandEndPayload(
  payload: Record<string, unknown> & { call_id: string },
  uuid: string,
  timestamp: string,
  context?: CodexToolCallContext,
): Message {
  const aggregatedOutput =
    getStringField(payload, "aggregated_output") ??
    getStringField(payload, "aggregatedOutput") ??
    getStringField(payload, "formatted_output") ??
    [getStringField(payload, "stdout"), getStringField(payload, "stderr")]
      .filter((value): value is string => !!value)
      .join("\n");
  const normalized = normalizeCodexCommandExecutionOutput(
    {
      aggregatedOutput,
      exitCode:
        getNumberField(payload, "exit_code") ??
        getNumberField(payload, "exitCode"),
      status: getStringField(payload, "status"),
    },
    context,
  );

  const toolResult: ContentBlock = {
    type: "tool_result",
    tool_use_id: payload.call_id,
    content: normalized.content,
    ...(normalized.isError && { is_error: true }),
  };

  return {
    uuid,
    type: "user",
    message: {
      role: "user",
      content: [toolResult],
    },
    ...(normalized.structured !== undefined && {
      toolUseResult: normalized.structured,
    }),
    timestamp,
  };
}

const CODEX_COMPACT_HISTORY_PREVIEW_MAX_ITEMS = 12;
const CODEX_COMPACT_HISTORY_PREVIEW_MAX_CHARS = 4_000;

/**
 * Build a short, expandable preview of turns Codex kept after compaction.
 * The full replacement_history can be huge; this is for the transcript chip.
 */
function formatCodexCompactReplacementHistory(
  history: unknown[] | undefined,
): string | undefined {
  if (!history || history.length === 0) {
    return undefined;
  }
  const lines: string[] = [];
  for (const item of history) {
    if (lines.length >= CODEX_COMPACT_HISTORY_PREVIEW_MAX_ITEMS) {
      lines.push(
        `…and ${history.length - CODEX_COMPACT_HISTORY_PREVIEW_MAX_ITEMS} more retained items`,
      );
      break;
    }
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const role =
      typeof record.role === "string"
        ? record.role
        : record.type === "message" && typeof record.role === "string"
          ? record.role
          : undefined;
    const content = record.content;
    let text = "";
    if (typeof content === "string") {
      text = content;
    } else if (Array.isArray(content)) {
      text = content
        .map((block) => {
          if (!block || typeof block !== "object") return "";
          const b = block as Record<string, unknown>;
          if (typeof b.text === "string") return b.text;
          if (typeof b.input_text === "string") return b.input_text;
          if (typeof b.output_text === "string") return b.output_text;
          return "";
        })
        .filter(Boolean)
        .join("\n");
    }
    text = text.trim();
    if (!text) continue;
    const label =
      role ?? (typeof record.type === "string" ? record.type : "item");
    const clipped =
      text.length > 500 ? `${text.slice(0, 500).trimEnd()}…` : text;
    lines.push(`[${label}] ${clipped}`);
  }
  if (lines.length === 0) {
    return undefined;
  }
  let body = `Preserved after compact (${history.length} history item${history.length === 1 ? "" : "s"}):\n\n${lines.join("\n\n")}`;
  if (body.length > CODEX_COMPACT_HISTORY_PREVIEW_MAX_CHARS) {
    body = `${body.slice(0, CODEX_COMPACT_HISTORY_PREVIEW_MAX_CHARS).trimEnd()}…`;
  }
  return body;
}

export function convertCodexCompactedEntry(
  entry: CodexCompactedEntry,
  index: number,
): Message {
  const uuid = `codex-compacted-${codexEntryPosition(entry, index)}-${entry.timestamp}`;
  const providerMessage =
    typeof entry.payload.message === "string"
      ? entry.payload.message.trim()
      : "";
  const compactSummaryText =
    providerMessage ||
    formatCodexCompactReplacementHistory(entry.payload.replacement_history);
  return {
    uuid,
    type: "system",
    subtype: "compact_boundary",
    // Short chip label; expandable body lives in compactSummaryText.
    content: "Context compacted",
    ...(compactSummaryText ? { compactSummaryText } : {}),
    timestamp: entry.timestamp,
  };
}

export function convertCodexEventMsg(
  entry: CodexEventMsgEntry,
  index: number,
  toolCallContexts: Map<string, CodexToolCallContext>,
  toolUseMessages: Map<string, Message>,
  closedToolResultIds: Set<string>,
  sessionId: string,
): Message | null {
  const payloadUnknown: unknown = entry.payload;
  const uuid = `codex-event-${codexEntryPosition(entry, index)}-${entry.timestamp}`;

  if (isCodexExecCommandEndPayload(payloadUnknown)) {
    const context = toolCallContexts.get(payloadUnknown.call_id);
    if (!context) {
      return null;
    }
    // Tool result: key on call_id so it matches the live stream's result uuid.
    const message = convertCodexExecCommandEndPayload(
      payloadUnknown,
      `${payloadUnknown.call_id}-result`,
      entry.timestamp,
      context,
    );
    toolCallContexts.delete(payloadUnknown.call_id);
    toolUseMessages.delete(payloadUnknown.call_id);
    closedToolResultIds.add(payloadUnknown.call_id);
    return message;
  }

  const payload = entry.payload;

  if (isCodexUserMessageEventEntry(entry)) {
    return {
      uuid:
        codexUserMessageEventClientId(entry) ??
        codexUserMessageEventItemId(entry) ??
        uuid,
      type: "user",
      codexUserTurnProvenance: "event-only",
      message: {
        role: "user",
        content: codexUserMessageEventText(entry, false),
      },
      timestamp: entry.timestamp,
    };
  }

  switch (payload.type) {
    case "agent_message":
      return {
        uuid,
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: payload.message }],
        },
        timestamp: entry.timestamp,
      };

    case "agent_reasoning":
      return {
        uuid,
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "thinking", thinking: payload.text }],
        },
        timestamp: entry.timestamp,
      };

    case "task_complete":
      return {
        uuid: `codex-turn-complete-${payload.turn_id}-${entry.timestamp}`,
        type: "system",
        subtype: "turn_complete",
        session_id: sessionId,
        codexTurnId: payload.turn_id,
        timestamp: entry.timestamp,
      };

    case "turn_aborted":
      return abortedTurnRow(
        payload,
        getCodexEventPayloadTurnId(payload),
        uuid,
        entry.timestamp,
      );

    case "sub_agent_activity":
      return subagents.persistedSubagentNotice(entry, uuid);

    case "context_compacted":
      return {
        uuid,
        type: "system",
        subtype: "compact_boundary",
        content: "Context compacted",
        timestamp: entry.timestamp,
      };

    case "item_completed": {
      const asyncMessage = getCodexAsyncAgentMessageItem(entry);
      if (!asyncMessage) return subagents.persistedSubagentNotice(entry, uuid);
      return {
        uuid: asyncMessage.id,
        type: "assistant",
        message: {
          role: "assistant",
          content: [{ type: "text", text: asyncMessage.text }],
        },
        codexAgentMessageDelivery: "async",
        ...(asyncMessage.questions
          ? { codexAsyncQuestions: asyncMessage.questions }
          : {}),
        timestamp: entry.timestamp,
      };
    }

    default:
      return null;
  }
}
