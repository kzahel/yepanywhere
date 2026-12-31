import {
  type AskLocator,
  formatAskLocator,
  parseAskLocator,
  type YaAskTarget,
} from "./yaAskBlocks.js";

/**
 * How YA's notes to a boss name a question of another session, and tell it of
 * an answer the user gave there. The boss copies the pointer into a targeted
 * `[YA-ASK]`, and the client finds the question by it. Contract:
 * topics/project-boss.md.
 */

/** `ask=<messageId>:<index>` or `request=<id>`, as a `[YA-ASK]` writes it. */
export type AskPointer = `ask=${string}` | `request=${string}`;

/** Longest list in one line; a session with more is opened, not listed. */
const MAX_POINTERS = 8;
const MAX_ANSWER = 300;

export const askPointer = (ask: AskLocator): AskPointer =>
  `ask=${formatAskLocator(ask)}`;

export const requestPointer = (requestId: string): AskPointer =>
  `request=${requestId}`;

/** What a targeted block points at; undefined when it only names a session. */
export function targetPointer(
  target: Pick<YaAskTarget, "ask" | "requestId">,
): AskPointer | undefined {
  if (target.ask) return askPointer(target.ask);
  return target.requestId ? requestPointer(target.requestId) : undefined;
}

/** Finds a passed-on question among the answers `directAnswersInTurn` reads. */
export function targetAnswerKey(target: YaAskTarget): string | undefined {
  const pointer = targetPointer(target);
  return pointer && directAnswerKey(target.sessionId, pointer);
}

export function parseAskPointer(
  text: string,
): Pick<YaAskTarget, "ask" | "requestId"> | undefined {
  const at = text.indexOf("=");
  const value = text.slice(at + 1);
  if (text.startsWith("request="))
    return /^[^\s\]]+$/.test(value) ? { requestId: value } : undefined;
  const ask = text.startsWith("ask=") ? parseAskLocator(value) : undefined;
  return ask && { ask };
}

/** Follows the questions in a news line, in their order. */
export const formatAskPointers = (pointers: readonly AskPointer[]): string =>
  pointers.length ? ` [${pointers.slice(0, MAX_POINTERS).join(" ")}]` : "";

const POINTERS =
  / \[((?:ask|request)=[^\s\]]+(?: (?:ask|request)=[^\s\]]+)*)\](?= \(waiting since [^()]*\)$|$)/;

/** A news line's words, and what its questions are. */
export function splitAskPointers(line: string): {
  text: string;
  pointers: AskPointer[];
} {
  const match = POINTERS.exec(line);
  if (!match) return { text: line, pointers: [] };
  return {
    text:
      line.slice(0, match.index) + line.slice(match.index + match[0].length),
    pointers: match[1]!.split(" ") as AskPointer[],
  };
}

const oneLine = (text: string) =>
  text.replace(/\s+/g, " ").trim().slice(0, MAX_ANSWER);

/** The line that tells a boss what the user answered without it. */
export const formatDirectAnswer = (
  sessionId: string,
  pointer: string,
  answer: string,
): string =>
  `User answered ${sessionId.slice(0, 8)} (${pointer}): "${oneLine(answer)}"`;

/** One question among those of every session under a boss. */
export const directAnswerKey = (sessionId: string, pointer: AskPointer) =>
  `${sessionId.slice(0, 8)}:${pointer}`;

const NOTE = /<ya-boss>\n([\s\S]*?)\n<\/ya-boss>/g;
const ANSWERED = /^ *User answered (\S+) \(((?:ask|request)=\S+)\): "(.*)"$/gm;

/** The answers a boss's turn tells it of, by `directAnswerKey`. */
export function directAnswersInTurn(text: string): Map<string, string> {
  const answers = new Map<string, string>();
  if (text.includes("<ya-boss>"))
    for (const [, note] of text.matchAll(NOTE))
      for (const [, session, pointer, answer] of note!.matchAll(ANSWERED))
        answers.set(directAnswerKey(session!, pointer as AskPointer), answer!);
  return answers;
}
