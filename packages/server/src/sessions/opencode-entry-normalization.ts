import type {
  OpenCodeSessionEntry,
  OpenCodeStoredPart,
} from "@yep-anywhere/shared";
import {
  normalizeOpenCodeTool,
  normalizeOpenCodeToolResult,
} from "../sdk/providers/opencode-tools.js";
import type { ContentBlock, Message } from "../supervisor/types.js";

export function convertOpenCodeEntries(
  entries: OpenCodeSessionEntry[],
): Message[] {
  const messages: Message[] = [];

  for (const entry of entries) {
    const { message, parts } = entry;
    const uuid = message.id;
    const timestamp = message.time?.created
      ? new Date(message.time.created).toISOString()
      : undefined;

    const content = convertOpenCodeParts(parts);
    const assistantContent =
      message.role === "assistant"
        ? content.filter((block) => block.type !== "tool_result")
        : content;

    messages.push({
      uuid,
      type: message.role,
      message: {
        role: message.role,
        content: assistantContent,
        model: message.modelID,
        usage: message.tokens
          ? {
              input_tokens: message.tokens.input,
              output_tokens: message.tokens.output,
              cache_read_input_tokens: message.tokens.cache?.read,
            }
          : undefined,
      },
      timestamp,
      // Include OpenCode-specific fields
      ...(message.parentID && { parentId: message.parentID }),
      ...(message.mode && { mode: message.mode }),
      ...(message.agent && { agent: message.agent }),
      ...(message.finish && { finish: message.finish }),
    });

    if (message.role !== "assistant") continue;
    for (const part of parts) {
      const result = convertOpenCodeToolResultPart(part);
      if (!result) continue;
      messages.push({
        uuid: `${uuid}:${part.callID}:result`,
        type: "user",
        message: {
          role: "user",
          content: [result.block],
        },
        timestamp,
        ...(result.toolUseResult !== undefined
          ? { toolUseResult: result.toolUseResult }
          : {}),
      });
    }
  }

  return messages;
}

export function convertOpenCodeParts(
  parts: OpenCodeStoredPart[],
): ContentBlock[] {
  const blocks: ContentBlock[] = [];

  for (const part of parts) {
    switch (part.type) {
      case "text":
        if (part.text) {
          blocks.push({
            type: "text",
            text: part.text,
          });
        }
        break;

      case "reasoning":
        // Durable thinking — the live path already maps reasoning to a thinking
        // block; without this, reloaded OpenCode history dropped all thought
        // text. Some reasoning parts carry empty text (timing-only); skip those.
        if (part.text) {
          blocks.push({
            type: "thinking",
            thinking: part.text,
          });
        }
        break;

      case "tool":
        if (part.tool && part.callID) {
          // Tool use block, with name/fields normalized to YA's rich renderers.
          const normalized = normalizeOpenCodeTool(
            part.tool,
            part.state?.input,
          );
          blocks.push({
            type: "tool_use",
            id: part.callID,
            name: normalized.name,
            input: normalized.input,
          });

          // Once the tool settles (completed OR error), add a result block.
          // Previously only "completed" was handled, so failed tools silently
          // dropped their error text on reload.
          const result = convertOpenCodeToolResultPart(part);
          if (result) blocks.push(result.block);
        }
        break;

      // Metadata / markers with no rich content of their own:
      // - step-start/step-finish: turn-step boundaries (token usage is carried
      //   at the message level in convertOpenCodeEntries).
      // - patch: a snapshot {hash, files} of a file change; the actual edit is
      //   already rendered by its edit/write tool block, so this is redundant.
      // - compaction: a context-compaction marker (opencode 1.16+).
      case "step-start":
      case "step-finish":
      case "patch":
      case "compaction":
        break;

      default:
        // Unknown part type - skip
        break;
    }
  }

  return blocks;
}

function convertOpenCodeToolResultPart(
  part: OpenCodeStoredPart,
): { block: ContentBlock; toolUseResult?: unknown } | undefined {
  if (part.type !== "tool" || !part.tool || !part.callID) return undefined;
  const status = part.state?.status;
  if (status !== "completed" && status !== "error") return undefined;
  const error = part.state?.error;
  const content =
    error ??
    (typeof part.state?.output === "string"
      ? part.state.output
      : JSON.stringify(part.state?.output ?? ""));
  return {
    block: {
      type: "tool_result",
      tool_use_id: part.callID,
      content,
      is_error: status === "error" || Boolean(error),
    },
    toolUseResult: normalizeOpenCodeToolResult(
      part.tool,
      part.state?.attachments,
    ),
  };
}
