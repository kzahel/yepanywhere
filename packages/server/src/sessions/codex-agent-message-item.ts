import {
  type CodexAsyncUserInputQuestion,
  type CodexSessionEntry,
  isRecord,
  normalizeCodexAsyncUserInputQuestions,
} from "@yep-anywhere/shared";

export interface CodexAsyncAgentMessageItem {
  id: string;
  text: string;
  questions?: CodexAsyncUserInputQuestion[];
}

/** Read the canonical persisted form of a Codex asynchronous agent message. */
export function getCodexAsyncAgentMessageItem(
  entry: CodexSessionEntry | undefined,
): CodexAsyncAgentMessageItem | null {
  if (entry?.type !== "event_msg" || entry.payload.type !== "item_completed") {
    return null;
  }
  const item = entry.payload.item;
  if (
    !isRecord(item) ||
    item.type !== "AgentMessage" ||
    item.delivery !== "async" ||
    typeof item.id !== "string" ||
    !Array.isArray(item.content)
  ) {
    return null;
  }

  const textParts: string[] = [];
  for (const content of item.content) {
    if (
      !isRecord(content) ||
      content.type !== "Text" ||
      typeof content.text !== "string"
    ) {
      return null;
    }
    textParts.push(content.text);
  }

  const questions = normalizeCodexAsyncUserInputQuestions(item.questions);
  if (item.questions !== undefined && !questions) return null;

  return {
    id: item.id,
    text: textParts.join(""),
    ...(item.questions !== undefined ? { questions } : {}),
  };
}
