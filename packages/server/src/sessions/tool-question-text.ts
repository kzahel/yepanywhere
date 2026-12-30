import { isRecord } from "@yep-anywhere/shared";
import type { Message } from "../supervisor/types.js";
import { getCodexMessageSourceId } from "./codex-message-identity.js";
import { type VisibleMessageText, visibleMessageText } from "./message-text.js";

const string = (value: unknown) => (typeof value === "string" ? [value] : []);
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

/** The headers, questions and choices in one question tool call's input. */
function questionLines(input: unknown): string[] {
  if (!isRecord(input)) return [];
  return list(input.questions)
    .filter(isRecord)
    .flatMap((question) => [
      ...string(question.header),
      ...string(question.question),
      ...list(question.options).flatMap((option) =>
        isRecord(option)
          ? [...string(option.label), ...string(option.description)]
          : string(option),
      ),
    ]);
}

/** Codex saves its blocking question tool under its own name. */
function isQuestionTool(name: unknown): boolean {
  return name === "AskUserQuestion" || name === "request_user_input";
}

/** Whether `text` holds `part` whole, not as the start of a longer key. */
function says(text: string, part: string): boolean {
  const literal = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w-])${literal}(?![\\w-])`).test(text);
}

/**
 * What an assistant message asks the user outside its readable text: a
 * question tool's input, and any part of Codex's async questions its text
 * leaves out. The user reads these as conversation, so issue references in
 * them count, but they stay apart from `visibleMessageText`, whose text and
 * offsets content search uses. Each part is its own text, so a code fence in
 * one option cannot hide the next.
 */
export function toolQuestionTexts(message: Message): VisibleMessageText[] {
  if (message.type !== "assistant" || message.isMeta || message.isSynthetic)
    return [];
  const id =
    message.uuid ?? (typeof message.id === "string" ? message.id : undefined);
  if (!id) return [];
  const asked = list(message.message?.content ?? message.content)
    .filter(isRecord)
    .flatMap((block) =>
      block.type === "tool_use" && isQuestionTool(block.name)
        ? questionLines(block.input)
        : [],
    );
  if (message.codexAsyncQuestions) {
    const said = visibleMessageText(message)?.text ?? "";
    for (const { title, options } of message.codexAsyncQuestions)
      for (const part of [title, ...(options ?? [])])
        if (!says(said, part)) asked.push(part);
  }
  const source = getCodexMessageSourceId(message) ?? id;
  return asked.map((text, index) => ({
    id,
    // Its offsets are its own, so it must not share the prose's source ID.
    sourceId: `${source}#question-${index}`,
    text,
    timestamp: message.timestamp,
    role: "assistant",
  }));
}
