import {
  normalizePiTimestamp,
  type PiContentBlock,
  type PiMessage,
  type PiSessionEntry,
} from "@yep-anywhere/shared/pi-schema";
import {
  piToolResultUuid,
  piTruncationNotice,
} from "../sdk/providers/pi-event-mapping.js";
import {
  PI_EFFORT_RETRY_ENTRY_TYPE,
  piEffortRetryNoticeText,
  readPiEffortRetryRecord,
} from "../sdk/providers/pi-effort-retry.js";
import { normalizePiTool } from "../sdk/providers/pi-tools.js";
import {
  assistantContentParts,
  formatAgentExcerpt,
  toolExcerpt,
} from "./agent-excerpt.js";
import { type VisibleMessageText, visibleMessageText } from "./message-text.js";

export type PiTranscriptNode = Extract<
  PiSessionEntry,
  { type: "message" | "custom" | "compaction" }
>;

export type PiAssistant = Extract<PiMessage, { role: "assistant" }>;

export function piEntry(value: unknown): PiSessionEntry | undefined {
  const entry = value as PiSessionEntry | null;
  return typeof entry?.id === "string" ? entry : undefined;
}

export function parsePiLine(line: string): PiSessionEntry | undefined {
  try {
    return piEntry(JSON.parse(line));
  } catch {
    return undefined;
  }
}

export function isPiRetry(entry: PiSessionEntry): boolean {
  return (
    entry.type === "custom" && entry.customType === PI_EFFORT_RETRY_ENTRY_TYPE
  );
}

export function isPiTranscriptNode(
  entry: PiSessionEntry,
): entry is PiTranscriptNode {
  return (
    entry.type === "message" || entry.type === "compaction" || isPiRetry(entry)
  );
}

/**
 * The ID a saved message has wherever YA shows it, the same as its live row's.
 * Pi's node ID stands in for messages saved without YA's extension.
 */
export function piMessageId(nodeId: string, message: unknown): string {
  const { role, yaMessageId, toolCallId } = (message ?? {}) as {
    role?: unknown;
    yaMessageId?: unknown;
    toolCallId?: unknown;
  };
  if (role === "toolResult")
    return toolCallId ? piToolResultUuid(String(toolCallId)) : nodeId;
  return (role === "user" || role === "assistant") &&
    typeof yaMessageId === "string" &&
    yaMessageId
    ? yaMessageId
    : nodeId;
}

/**
 * Every YA input a saved prompt stands for: its own, and interrupted steers
 * sent with it. Undefined when YA's extension did not identify the prompt.
 */
export function piInputMessageIds(
  message: Extract<PiMessage, { role: "user" }>,
): string[] | undefined {
  const { yaMessageId, yaInputMessageIds } = message;
  if (typeof yaMessageId !== "string" || !yaMessageId) return;
  return Array.isArray(yaInputMessageIds) ? yaInputMessageIds : [yaMessageId];
}

export function isPiCompaction(entry: PiSessionEntry): boolean {
  return (
    entry.type === "compaction" &&
    typeof entry.summary === "string" &&
    typeof entry.tokensBefore === "number"
  );
}

export function piContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part: PiContentBlock) =>
      part?.type === "text" && typeof part.text === "string" ? part.text : "",
    )
    .filter(Boolean)
    .join("\n");
}

export function piPromptTitle(content: unknown): string | null {
  return piContentText(content).trim().split("\n")[0]?.trim() || null;
}

export function piModelFromEntry(entry: PiSessionEntry): string | undefined {
  if (entry.type === "model_change" && entry.modelId)
    return entry.provider
      ? `${entry.provider}/${entry.modelId}`
      : entry.modelId;
  const message = entry.type === "message" ? entry.message : undefined;
  if (message?.role === "assistant") return piAssistantModel(message);
  return undefined;
}

function piAssistantModel(message: PiAssistant): string | undefined {
  if (message.model)
    return message.provider
      ? `${message.provider}/${message.model}`
      : message.model;
  return undefined;
}

export function piModelFromPath(
  path: readonly PiSessionEntry[],
): string | null {
  for (let index = path.length - 1; index >= 0; index--) {
    const model = piModelFromEntry(path[index]!);
    if (model) return model;
  }
  return null;
}

export interface PiUsageEvidence {
  model?: string;
  inputTokens: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Null settles usage at a compaction. Undefined leaves the older search open. */
export function piUsageFromEntry(
  entry: PiSessionEntry,
): PiUsageEvidence | null | undefined {
  if (entry.type === "compaction") return null;
  const message = entry.type === "message" ? entry.message : undefined;
  if (
    message?.role !== "assistant" ||
    !message.usage ||
    message.stopReason === "error" ||
    message.stopReason === "aborted"
  )
    return;
  const {
    input = 0,
    output = 0,
    cacheRead = 0,
    cacheWrite = 0,
    totalTokens,
  } = message.usage;
  // Pi seeds its live estimate from the last usable request's total.
  const inputTokens = totalTokens || input + output + cacheRead + cacheWrite;
  if (Number.isFinite(inputTokens) && inputTokens > 0)
    return {
      model: piAssistantModel(message),
      inputTokens,
      output,
      cacheRead,
      cacheWrite,
    };
  return undefined;
}

export function piUsageFromPath(
  path: readonly PiSessionEntry[],
): PiUsageEvidence | null {
  for (let index = path.length - 1; index >= 0; index--) {
    const usage = piUsageFromEntry(path[index]!);
    if (usage !== undefined) return usage;
  }
  return null;
}

export function piAssistantExtraText(message: PiAssistant) {
  const notice = piTruncationNotice(message.stopReason);
  if (notice) return notice;
  const blocks = Array.isArray(message.content) ? message.content : [];
  if (
    message.stopReason === "error" &&
    typeof message.errorMessage === "string" &&
    message.errorMessage.trim() &&
    !String(blocks.find((block) => block?.type === "toolCall")?.id ?? "") &&
    !blocks.some(
      (block) =>
        block?.type === "text" &&
        typeof block.text === "string" &&
        block.text.trim(),
    )
  ) {
    return { type: "text", text: message.errorMessage } as const;
  }
  return undefined;
}

/** What a message entry says, under the ID its message has in YA. */
export function piVisibleText(
  entry: Extract<PiSessionEntry, { type: "message" }>,
): VisibleMessageText | null {
  const { message } = entry;
  if (message?.role !== "user" && message?.role !== "assistant") return null;
  const extra =
    message.role === "assistant" ? piAssistantExtraText(message) : undefined;
  const content = extra
    ? [...(Array.isArray(message.content) ? message.content : []), extra]
    : message.content;
  return visibleMessageText({
    type: message.role,
    uuid: piMessageId(entry.id, message),
    timestamp: normalizePiTimestamp(entry.timestamp, message.timestamp),
    content:
      message.role === "assistant" && !Array.isArray(content)
        ? undefined
        : content,
  });
}

export function piAssistantExcerpt(
  message: PiAssistant,
  includeNotice = true,
): string | undefined {
  const blocks = Array.isArray(message.content) ? message.content : [];
  const extra = includeNotice ? piAssistantExtraText(message) : undefined;
  return (
    formatAgentExcerpt(
      assistantContentParts(extra ? [...blocks, extra] : blocks).text,
    ) || undefined
  );
}

/** Retry notices move to the end of their interval between prompts or compactions. */
export function piSummaryExcerpt(
  nodes: readonly PiTranscriptNode[],
): string | undefined {
  let prose: string | undefined;
  let tool: string | undefined;
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (node?.type === "custom") {
      const retry = readPiEffortRetryRecord(node.data);
      const notice =
        retry && formatAgentExcerpt(piEffortRetryNoticeText(retry, true));
      if (notice) return notice;
    }
    if (node?.type === "compaction" && isPiCompaction(node) && prose)
      return prose;
    if (node?.type !== "message") continue;
    const message = node.message;
    if (message?.role === "user" && prose) return prose;
    if (message?.role !== "assistant" || prose) continue;
    prose = piAssistantExcerpt(message);
    if (!prose && !tool && Array.isArray(message.content)) {
      const call = message.content.find((block) => block?.type === "toolCall");
      if (call) tool = normalizePiTool(String(call.name ?? "tool"), {}).name;
    }
  }
  return prose ?? toolExcerpt(tool);
}
