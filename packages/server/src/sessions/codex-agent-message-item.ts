import {
  type CodexAsyncUserInputQuestion,
  type CodexSessionEntry,
  isRecord,
  normalizeCodexAsyncUserInputQuestions,
} from "@yep-anywhere/shared";
import { isCodexCompactionOutput } from "../codex/compaction-output.js";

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

/**
 * An assistant message's text blocks under the id its transcript row has.
 * Codex saves an ordinary message twice, as a response item and as a completed
 * item with the same id; either copy answers. A response item from an older
 * Codex without an id has none a reader could match, and is skipped.
 */
export function getCodexAssistantText(
  entry: CodexSessionEntry,
): { id: string; texts: string[] } | null {
  if (entry.type === "response_item") {
    const { payload } = entry;
    if (
      payload.type !== "message" ||
      payload.role !== "assistant" ||
      !payload.id ||
      isCodexCompactionOutput(entry)
    )
      return null;
    return {
      id: payload.id,
      texts: payload.content.flatMap((block) =>
        "text" in block && typeof block.text === "string" ? [block.text] : [],
      ),
    };
  }
  if (entry.type !== "event_msg" || entry.payload.type !== "item_completed")
    return null;
  const item = entry.payload.item;
  if (
    !isRecord(item) ||
    item.type !== "AgentMessage" ||
    typeof item.id !== "string" ||
    !Array.isArray(item.content)
  )
    return null;
  return {
    id: item.id,
    texts: item.content.flatMap((block: unknown) =>
      isRecord(block) && typeof block.text === "string" ? [block.text] : [],
    ),
  };
}
