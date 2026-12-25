import type { Message } from "@yep-anywhere/shared/transcript/message";
import { trimConversationBodies } from "@yep-anywhere/shared/transcript/conversationBodyTrim";
import { isRecord } from "@yep-anywhere/shared";

/** Shorter strings are not worth a copy, and may be placeholders. */
const MIN_IMAGE_CHARS = 1024;
const IMAGE_BYTE_FIELDS = ["data", "base64", "image_url", "url"] as const;

const isImageBytes = (text: unknown): text is string =>
  typeof text === "string" &&
  text.length >= MIN_IMAGE_CHARS &&
  (text.startsWith("data:image/") ||
    /^[A-Za-z0-9+/=\s]+$/.test(text.slice(0, MIN_IMAGE_CHARS)));

/** The value itself when it holds no inline image. */
function withoutImageBytes(value: unknown): unknown {
  if (Array.isArray(value)) {
    const next = value.map(withoutImageBytes);
    return next.some((item, index) => item !== value[index]) ? next : value;
  }
  if (!isRecord(value)) return value;
  let next: Record<string, unknown> | undefined;
  for (const [key, field] of Object.entries(value)) {
    const kept =
      (IMAGE_BYTE_FIELDS as readonly string[]).includes(key) &&
      isImageBytes(field)
        ? ""
        : withoutImageBytes(field);
    if (kept !== field) {
      next ??= { ...value };
      next[key] = kept;
    }
  }
  return next ?? value;
}

const reportsError = (message: Message): boolean => {
  const content = message.message?.content ?? message.content;
  return (
    Array.isArray(content) && content.some((block) => block.is_error === true)
  );
};

/**
 * A window without what a v0 answer leaves out: the bytes of inline images, the
 * bodies of routine tool calls and old thinking. Every message, block, ID,
 * status and failure stays, so the answer is the same.
 */
export function withoutUnreturnedContent(
  messages: Message[],
): readonly Message[] {
  return trimConversationBodies(
    messages.map((message) =>
      // A failure is quoted as the provider wrote it.
      reportsError(message) ? message : (withoutImageBytes(message) as Message),
    ),
  ).messages;
}
