import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";

/** OpenCode file part for the message POST (used to carry inline images). */
export interface OpenCodeFilePartInput {
  type: "file";
  mime: string;
  url: string;
  filename?: string;
}

/**
 * Extract text content from a user message.
 */
export function extractTextFromMessage(message: SDKUserMessage): string {
  const content = message.message?.content;
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    // Extract text from content blocks
    return content
      .flatMap((block) =>
        typeof block === "object" && block.type === "text" ? [block.text] : [],
      )
      .join("\n");
  }
  return "";
}

/**
 * Convert any base64 image content blocks on a user message into OpenCode
 * file parts (a data-URL `url` + mime), so pasted/uploaded images are sent to
 * OpenCode instead of being dropped. Non-image content is untouched.
 */
export function extractImageFileParts(
  message: SDKUserMessage,
): OpenCodeFilePartInput[] {
  const content = message.message?.content;
  if (!Array.isArray(content)) return [];
  const parts: OpenCodeFilePartInput[] = [];
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const b = block as {
      type?: string;
      source?: { type?: string; media_type?: string; data?: string };
    };
    if (b.type === "image" && b.source?.type === "base64" && b.source.data) {
      const mime = b.source.media_type || "image/png";
      parts.push({
        type: "file",
        mime,
        url: `data:${mime};base64,${b.source.data}`,
      });
    }
  }
  return parts;
}
