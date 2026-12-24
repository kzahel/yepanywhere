import type { ContentBlock, Message } from "./message.js";
import { taggedText, withoutTagged } from "./taggedText.js";

const AGENT_ID_RE = /^agentId:\s*(\S+)/m;
/** A background launch answers at once, with a note only for the agent. */
const BACKGROUND_LAUNCH_RE = /^Async agent launched successfully\b/m;
/** How Claude's answer for a refused call begins. */
const REFUSAL = "The user doesn't want to ";
const STOPPED_WHILE_RUNNING_RE = /\bthis call was stopped while running\b/;
/** The harness frames a child's report for the agent that asked for it. */
const HAND_BACK = "[Subagent hand-back]";
const HAND_BACK_END = "The report follows:\n";

/**
 * Parse Agent tool result from text content blocks (SDK 0.2.76+).
 *
 * New SDK embeds agentId and usage stats in text rather than a structured
 * tool_use_result. Example text block:
 *   "agentId: abc123 (for resuming...)\n<usage>total_tokens: 1234\ntool_uses: 5\nduration_ms: 6789</usage>"
 *
 * Returns a TaskResult-shaped object for the renderer, or undefined if not parseable.
 */
export function parseAgentResultFromText(
  block: ContentBlock,
): Record<string, unknown> | undefined {
  const fullText = resultText(block);
  if (!fullText) return undefined;

  // Extract agentId
  const agentIdMatch = fullText.match(AGENT_ID_RE);
  if (!agentIdMatch) return undefined;
  if (BACKGROUND_LAUNCH_RE.test(fullText)) {
    return {
      agentId: agentIdMatch[1],
      status: "async_launched",
      isAsync: true,
    };
  }

  const displayContent = extractAgentDisplayContent(block);

  const result: Record<string, unknown> = {
    agentId: agentIdMatch[1],
    status: "completed",
  };
  if (displayContent && displayContent.length > 0) {
    result.content = displayContent;
  }

  // Extract usage stats from <usage> block
  const usage = taggedText(fullText, "usage");
  if (usage) {
    const tokens = usage.match(/(?:total|subagent)_tokens:\s*(\d+)/);
    const tools = usage.match(/tool_uses:\s*(\d+)/);
    const duration = usage.match(/duration_ms:\s*(\d+)/);
    if (tokens?.[1]) result.totalTokens = Number(tokens[1]);
    if (tools?.[1]) result.totalToolUseCount = Number(tools[1]);
    if (duration?.[1]) result.totalDurationMs = Number(duration[1]);
  }

  return result;
}

/**
 * Claude answers a call that was stopped while it ran with the text of a
 * refused one, and corrects itself only further on in that text.
 */
export function wasStoppedWhileRunning(text: string): boolean {
  return STOPPED_WHILE_RUNNING_RE.test(text);
}

/**
 * What Claude says of a call that was stopped while it ran, without the refusal
 * it corrects. A failed command can print the same words, so they count only
 * after a refusal.
 */
export function stoppedToolResultText(block: ContentBlock): string | undefined {
  if (block.is_error !== true) return undefined;
  const text = resultText(block);
  if (!text.startsWith(REFUSAL)) return undefined;
  const correction = text.search(STOPPED_WHILE_RUNNING_RE);
  return correction < 0 ? undefined : text.slice(correction);
}

/** The structured form of a tool's result, which its row prefers to the text. */
export function structuredToolResult(
  toolName: string,
  message: Message,
  block: ContentBlock,
): unknown {
  // Handle both camelCase (toolUseResult) and snake_case (tool_use_result) from SDK
  const structured =
    message.toolUseResult ??
    (message as Record<string, unknown>).tool_use_result;
  // The structured copy says only "User rejected tool use".
  if (structured && stoppedToolResultText(block) !== undefined)
    return undefined;
  if (structured || (toolName !== "Agent" && toolName !== "Task"))
    return structured;
  // SDK 0.2.76+: Agent tool has no structured tool_use_result.
  // Parse agentId and usage stats from the text content blocks instead.
  return parseAgentResultFromText(block);
}

function resultText(block: ContentBlock): string {
  // Content may be a string or array of content blocks
  const texts: string[] = [];
  if (typeof block.content === "string") {
    texts.push(block.content);
  } else if (Array.isArray(block.content)) {
    for (const cb of block.content as Array<{ type?: string; text?: string }>) {
      if (cb.type === "text" && cb.text) texts.push(cb.text);
    }
  }
  return texts.join("\n");
}

/** Only the lines `parseAgentResultFromText` reads as data, if it finds any. */
export function agentResultMetadataText(
  block: ContentBlock,
): string | undefined {
  const text = resultText(block);
  const agentId = text.match(AGENT_ID_RE)?.[0];
  if (!agentId) return undefined;
  const launched = text.match(BACKGROUND_LAUNCH_RE)?.[0];
  if (launched) return `${launched}\n${agentId}`;
  const usage = taggedText(text, "usage");
  return usage === undefined ? agentId : `${agentId}\n<usage>${usage}</usage>`;
}

/** The report without its frame, whose every line is indented. */
function withoutHandBackFrame(text: string): string {
  const frame = text.indexOf(HAND_BACK);
  const end = frame < 0 ? -1 : text.indexOf(HAND_BACK_END, frame);
  return end < 0
    ? text
    : text.slice(end + HAND_BACK_END.length).replace(/^ {2}/gm, "");
}

function stripAgentMetadata(text: string): string {
  return withoutTagged(
    withoutHandBackFrame(text).replace(/^agentId:\s*\S+.*$/gm, ""),
    "usage",
  ).trim();
}

function extractAgentDisplayContent(
  block: ContentBlock,
): ContentBlock[] | undefined {
  if (typeof block.content === "string") {
    const text = stripAgentMetadata(block.content);
    return text ? [{ type: "text", text }] : undefined;
  }

  if (!Array.isArray(block.content)) {
    return undefined;
  }

  const displayBlocks: ContentBlock[] = [];
  for (const contentBlock of block.content) {
    if (!contentBlock || typeof contentBlock !== "object") {
      continue;
    }

    if (contentBlock.type === "text" && typeof contentBlock.text === "string") {
      const text = stripAgentMetadata(contentBlock.text);
      if (!text) {
        continue;
      }
      displayBlocks.push({ ...contentBlock, text });
      continue;
    }

    displayBlocks.push(contentBlock as ContentBlock);
  }

  return displayBlocks.length > 0 ? displayBlocks : undefined;
}
