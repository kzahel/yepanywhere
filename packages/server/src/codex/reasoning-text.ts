/**
 * Readable text of a Codex reasoning item, shared by the live app-server
 * mapping and durable rollout normalization so both show the same thinking.
 *
 * App-server items carry `summary` and `content` as string arrays. Rollouts
 * carry `summary_text` and `reasoning_text`/`text` objects. A local model
 * served through an OpenAI-compatible endpoint produces no summary, so its
 * thinking is only in `content`. A summary wins when both have text; encrypted
 * reasoning alone has no readable text.
 */
export function codexReasoningText(item: {
  summary?: unknown;
  content?: unknown;
}): string {
  return (
    joinTextParts(item.summary, ["summary_text"]) ||
    joinTextParts(item.content, ["reasoning_text", "text"])
  );
}

function joinTextParts(value: unknown, types: readonly string[]): string {
  const parts: unknown[] = Array.isArray(value) ? value : [value];
  return parts
    .flatMap((part) => {
      if (typeof part === "string") return [part];
      if (!part || typeof part !== "object") return [];
      const { type, text } = part as { type?: unknown; text?: unknown };
      return typeof type === "string" &&
        types.includes(type) &&
        typeof text === "string"
        ? [text]
        : [];
    })
    .join("\n")
    .trim();
}
