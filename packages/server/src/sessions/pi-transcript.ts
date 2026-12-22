import type {
  PiContentBlock,
  PiMessage,
  PiSessionEntry,
} from "@yep-anywhere/shared/pi-schema";
import { piTruncationNotice } from "../sdk/providers/pi-event-mapping.js";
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

export function piModelFromPath(
  path: readonly PiSessionEntry[],
): string | null {
  let latestAssistant: string | null = null;
  for (let i = path.length - 1; i >= 0; i--) {
    const node = path[i];
    if (node?.type === "model_change" && node.modelId)
      return node.provider ? `${node.provider}/${node.modelId}` : node.modelId;
    const m = node?.type === "message" ? node.message : undefined;
    if (!latestAssistant && m?.role === "assistant" && m.model)
      latestAssistant = m.provider ? `${m.provider}/${m.model}` : m.model;
  }
  return latestAssistant;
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
