import type { PendingInputType } from "../app-types.js";
import { stripAgentApiBootstrapPrefix } from "../agent-api-bootstrap.js";
import { stripMachineControlPrompt } from "../machine-control-instructions.js";
import {
  isAutomaticBossMessage,
  splitProjectBossNote,
} from "../projectBoss.js";
import { stripQueuedTurnMarkers } from "./queuedTurnMarkers.js";

/** A wake neither ages questions nor answers a blocking one. Keep the
 * user's own reply when YA attached a note or batched a wake with it. */
export function questionTurnText(text: string): string | undefined {
  const prompt = stripMachineControlPrompt(stripAgentApiBootstrapPrefix(text));
  if (!prompt && text) return;
  if (!prompt.includes("<ya-boss>")) return prompt;
  const parts: string[] = [];
  let start = 0;
  const keep = (end: number) => {
    const body = stripQueuedTurnMarkers(prompt.slice(start, end));
    if (!isAutomaticBossMessage(body))
      parts.push(splitProjectBossNote(body).text);
  };
  // A configurable note can itself contain the queue's Markdown rule.
  for (const match of prompt.matchAll(
    /<ya-boss>\n[\s\S]*?\n<\/ya-boss>|\n--------\n\n/g,
  )) {
    if (match[0].startsWith("<")) continue;
    keep(match.index);
    start = match.index + match[0].length;
  }
  keep(prompt.length);
  return parts.length ? parts.join("\n--------\n\n") : undefined;
}

/**
 * `[YA-ASK]` blocks: how an agent whose harness has no fitting question tool
 * asks the user something in its reply text.
 *
 *   [YA-ASK mode=blocking]
 *   Q: Drop the old column?
 *   Options: Drop it | Keep it
 *   [/YA-ASK]
 *
 * Only a complete block on lines of its own counts. Code fences, inline code
 * and quotes are talk about the format, not questions.
 */
export type YaAskMode = "blocking" | "async";

export interface YaAskBlock {
  mode: YaAskMode;
  title: string;
  options: string[];
}

/** What every block starts with, for a cheap test before parsing. */
export const YA_ASK_MARKER = "[YA-ASK";
export const QUESTION_PREVIEW_TITLE_LIMIT = 320;

/** Bounded comparison hint for logs whose steps and live rows differ.
 * Include the full title and choices without copying them into the sidebar. */
export function askFingerprint(ask: {
  title: string;
  mode: YaAskMode;
  options: readonly string[];
}): string {
  const value = JSON.stringify([ask.mode, ask.title, ask.options]);
  let hash = 2166136261;
  for (let i = 0; i < value.length; i++)
    hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
  return (hash >>> 0).toString(16);
}

const OPEN = /^ {0,3}\[YA-ASK[ \t]+mode=(blocking|async)[ \t]*\][ \t]*$/;
const CLOSE = /^ {0,3}\[\/YA-ASK\][ \t]*$/;
const FENCE = /^ {0,3}(`{3,}|~{3,})/;

/** The question inside a block, or undefined when it asks nothing. */
function parseBody(
  lines: readonly string[],
): Omit<YaAskBlock, "mode"> | undefined {
  const question: string[] = [];
  const choices: string[] = [];
  let part: string[] | undefined;
  for (const line of lines) {
    const label = /^\s*(Q|Options):(.*)$/.exec(line);
    if (label?.[1] === "Q" && !question.length) part = question;
    else if (label?.[1] === "Options" && !choices.length) part = choices;
    else {
      part?.push(line);
      continue;
    }
    part.push(label[2]!);
  }
  const title = question.join("\n").trim();
  if (!title) return undefined;
  const options = choices
    .join(" ")
    .split("|")
    .map((option) => option.trim())
    .filter(Boolean);
  return { title, options };
}

/** The complete blocks in one message's text, in order. */
export function parseYaAskBlocks(text: string): YaAskBlock[] {
  const blocks: YaAskBlock[] = [];
  if (text.includes(YA_ASK_MARKER))
    visitAsks(text.split(/\r?\n/), (block) => blocks.push(block));
  return blocks;
}

/** Keep examples and incomplete blocks readable until a card replaces them. */
export function proseWithoutYaAsks(text: string): string {
  const lines = text.split(/\r?\n/);
  const prose: string[] = [];
  let start = 0;
  visitAsks(lines, (_, first, last) => {
    prose.push(lines.slice(start, first).join("\n"));
    start = last + 1;
  });
  if (!start) return text;
  prose.push(lines.slice(start).join("\n"));
  return prose
    .join("\n")
    .trimEnd()
    .replace(/^\s*\n/, "");
}

function visitAsks(
  lines: string[],
  visit: (block: YaAskBlock, first: number, last: number) => void,
) {
  let fence: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const marker = FENCE.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (
        marker[0] === fence[0] &&
        marker.length >= fence.length &&
        line.trim() === marker
      )
        fence = undefined;
      continue;
    }
    const mode = fence ? undefined : OPEN.exec(line)?.[1];
    if (!mode) continue;
    let end = index + 1;
    // Another opening line or a fence means this one was never closed.
    while (
      end < lines.length &&
      !CLOSE.test(lines[end]!) &&
      !OPEN.test(lines[end]!) &&
      !FENCE.test(lines[end]!)
    )
      end++;
    if (end === lines.length || !CLOSE.test(lines[end]!)) continue;
    const body = parseBody(lines.slice(index + 1, end));
    if (body) visit({ mode: mode as YaAskMode, ...body }, index, end);
    index = end;
  }
}

/**
 * The blocks in a message's content. A question's index within its message is
 * its place here, so server previews and the client's cards agree on it.
 */
export function yaAskBlocksInContent(content: unknown): YaAskBlock[] {
  if (typeof content === "string") return parseYaAskBlocks(content);
  if (!Array.isArray(content)) return [];
  return content.flatMap((block: { type?: unknown; text?: unknown } | null) =>
    block?.type === "text" && typeof block.text === "string"
      ? parseYaAskBlocks(block.text)
      : [],
  );
}

/** What decides whether a question preview still holds its session up. */
export interface AskPreview {
  mode?: YaAskMode;
  age: number;
}

/**
 * The questions that hold a session up: blocking, unanswered, and with no user
 * turn since. A preview without a mode is asynchronous.
 */
export function openBlockingAsks<Question extends AskPreview>(
  asks: { questions: readonly Question[] } | null | undefined,
): Question[] {
  return (
    asks?.questions.filter(
      ({ mode, age }) => mode === "blocking" && age === 0,
    ) ?? []
  );
}

/** Names one question across the session's previews and events. */
export const yaAskKey = (ask: { messageId: string; index: number }): string =>
  `ya-ask:${ask.messageId}:${ask.index}`;

/**
 * What a session's row says the user must do: its harness's own request, or a
 * blocking question in its text. A session that asked can still read as
 * working, because background work keeps it, so activity does not decide.
 */
export function attentionInputType(session: {
  pendingInputType?: PendingInputType;
  asyncQuestions?: { questions: readonly AskPreview[] } | null;
}): PendingInputType | undefined {
  if (session.pendingInputType) return session.pendingInputType;
  return openBlockingAsks(session.asyncQuestions).length
    ? "user-question"
    : undefined;
}
