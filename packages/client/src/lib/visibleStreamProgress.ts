import type { Message } from "../types";

export type StreamProgressSource = "stream_event" | "streamed-assistant";

function hasTextOrThinking(block: unknown): boolean {
  if (!block || typeof block !== "object") return false;
  const { text, thinking } = block as Record<string, unknown>;
  return (
    (typeof text === "string" && text.length > 0) ||
    (typeof thinking === "string" && thinking.length > 0)
  );
}

/** Which kind of live event, if any, put new text or thinking in front of the reader. */
export function visibleStreamProgressSource(
  message: Record<string, unknown>,
): StreamProgressSource | null {
  if (message.type === "assistant" && message._isStreaming === true) {
    const content = (message.message as Message["message"] | undefined)
      ?.content;
    const visible =
      typeof content === "string"
        ? content.length > 0
        : Array.isArray(content) && content.some(hasTextOrThinking);
    return visible ? "streamed-assistant" : null;
  }
  if (message.type !== "stream_event") return null;
  const event = message.event as Record<string, unknown> | undefined;
  if (event?.type === "content_block_delta" && hasTextOrThinking(event.delta))
    return "stream_event";
  if (
    event?.type === "content_block_start" &&
    hasTextOrThinking(event.content_block)
  )
    return "stream_event";
  return null;
}
