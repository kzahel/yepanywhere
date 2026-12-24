import type { AppContentBlock } from "@yep-anywhere/shared";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import type { BtwAsideTranscriptTurn } from "../components/BtwAsidePane";
import type { Message } from "../types";
import {
  stripQueuedTurnJoin,
  stripQueuedTurnMarkers,
} from "./queuedTurnMarkers";
import { messageContentToPlainText } from "./sessionMessageText";

export const BTW_ASIDE_PROMPT_MARKER = "[YA /btw aside]";
const BTW_ASIDE_PROMPT_START = /^(?=\[YA \/btw aside\]$)/m;
const BTW_ASIDE_PREVIEW_MAX_LENGTH = 700;

export function messageContentToBtwLiveText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => {
      if (!block || typeof block !== "object") {
        return "";
      }
      const value = block as AppContentBlock & Record<string, unknown>;
      if (value.type === "text" && typeof value.text === "string") {
        return value.text;
      }
      if (value.type === "thinking" && typeof value.thinking === "string") {
        return `Thinking: ${truncateBtwPreview(value.thinking)}`;
      }
      if (value.type === "tool_use" && typeof value.name === "string") {
        const input = value.input as Record<string, unknown> | undefined;
        const detail =
          (typeof input?.command === "string" && input.command) ||
          (typeof input?.cmd === "string" && input.cmd) ||
          (typeof input?.file_path === "string" && input.file_path) ||
          (typeof input?.query === "string" && input.query) ||
          (typeof input?.url === "string" && input.url) ||
          "";
        return detail
          ? `Using ${value.name}: ${truncateBtwPreview(detail)}`
          : `Using ${value.name}`;
      }
      return typeof value.content === "string" ? value.content : "";
    })
    .filter(Boolean)
    .join("\n");
}

export function truncateBtwPreview(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= BTW_ASIDE_PREVIEW_MAX_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, BTW_ASIDE_PREVIEW_MAX_LENGTH - 3).trimEnd()}...`;
}

function getMessagePlainText(message: Message | undefined): string {
  return (
    messageContentToPlainText(message?.content) ||
    messageContentToPlainText(message?.message?.content)
  );
}

function isAssistantRole(message: Message | undefined): message is Message {
  return (
    message?.type === "assistant" ||
    message?.role === "assistant" ||
    message?.message?.role === "assistant"
  );
}

function isUserRole(message: Message | undefined): message is Message {
  return (
    message?.type === "user" ||
    message?.role === "user" ||
    message?.message?.role === "user"
  );
}

export function getLatestAssistantText(messages: Message[]): string | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!isAssistantRole(message)) {
      continue;
    }

    const text = getMessagePlainText(message);
    if (text.trim()) {
      return truncateBtwPreview(text);
    }
  }
  return null;
}

/**
 * The side requests in one saved user row. Messages sent while the aside is
 * busy can be saved as one row holding several complete prompts.
 */
function getBtwSideRequests(message: Message): string[] {
  const text = getMessagePlainText(message);
  if (text.startsWith("[YA question aside ")) {
    return [getTextAfter(text, "[Question]")?.trim() ?? ""].filter(Boolean);
  }
  if (!text.includes(BTW_ASIDE_PROMPT_MARKER)) return [];
  const requests: string[] = [];
  for (const part of text.split(BTW_ASIDE_PROMPT_START)) {
    const request = getTextAfter(part, "[Side request]");
    if (request !== null) {
      requests.push(request);
    } else if (requests.length > 0) {
      // The request itself quotes the marker.
      requests.push(`${requests.pop()}${part}`);
    }
  }
  return requests
    .map((request, index) =>
      stripQueuedTurnMarkers(
        index < requests.length - 1 ? stripQueuedTurnJoin(request) : request,
      ).trim(),
    )
    .filter(Boolean);
}

function getTextAfter(text: string, marker: string): string | null {
  const index = text.indexOf(marker);
  return index < 0 ? null : text.slice(index + marker.length);
}

function getRowTurns(
  message: Message,
  fallbackId: string,
): BtwAsideTranscriptTurn[] {
  const messageId = getMessageId(message) || fallbackId;
  if (isUserRole(message)) {
    return getBtwSideRequests(message).map((text, index) => ({
      id: `${messageId}-user${index > 0 ? `-${index + 1}` : ""}`,
      role: "user",
      text,
    }));
  }
  if (!isAssistantRole(message)) {
    return [];
  }
  const assistantMessage = message as Message;
  const text = (
    messageContentToBtwLiveText(assistantMessage.content) ||
    messageContentToBtwLiveText(assistantMessage.message?.content)
  ).trim();
  return text
    ? [{ id: `${messageId}-assistant`, role: "assistant", text }]
    : [];
}

/** Turns of a complete aside transcript, without the inherited parent rows. */
export function getBtwTranscriptTurns(
  messages: Message[],
): BtwAsideTranscriptTurn[] {
  const startIndex = Math.max(
    0,
    messages.findIndex(
      (message) =>
        isUserRole(message) && getBtwSideRequests(message).length > 0,
    ),
  );
  return messages
    .slice(startIndex)
    .flatMap((message, index) =>
      getRowTurns(message, `message-${startIndex + index}`),
    );
}

/** The saved row to read after next time. */
export interface BtwTranscriptCursor {
  messageId: string;
  /** How many shown turns end at or before that row. */
  turnCount: number;
}

/**
 * The cursor for `turns` after reading `messages`. The newest row is left
 * after the cursor while it is the assistant's: its text can still grow under
 * the same ID, and the row can still be replaced or withdrawn.
 */
export function getBtwTranscriptCursor(
  messages: readonly Message[],
  turns: readonly BtwAsideTranscriptTurn[],
): BtwTranscriptCursor | undefined {
  let unsettledId: string | undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message) continue;
    const messageId = getMessageId(message);
    if (!messageId || !(isUserRole(message) || isAssistantRole(message))) {
      continue;
    }
    if (!unsettledId && isAssistantRole(message)) {
      unsettledId = messageId;
      continue;
    }
    const lastIsUnsettled =
      unsettledId !== undefined &&
      turns.at(-1)?.id === `${unsettledId}-assistant`;
    return { messageId, turnCount: turns.length - (lastIsUnsettled ? 1 : 0) };
  }
  return undefined;
}

/**
 * A skill named in a prompt is saved under the provider's own spelling: Codex
 * returns `/Code-Review` as `$code-review`, and Claude an alias as the skill's
 * name. Any such word therefore equals any other; a path is not one.
 */
function isSameRequest(left: string, right: string): boolean {
  const comparable = (text: string) =>
    stripQueuedTurnMarkers(text)
      .replace(/\s+/g, " ")
      .trim()
      .toLowerCase()
      .replace(/(^| )[/$][a-z0-9][a-z0-9._:-]*(?= |$)/g, "$1/*");
  return comparable(left) === comparable(right);
}

/**
 * Where a window of the aside session meets the shown turns: `row` is its
 * first row belonging to the aside, and it replaces `shown` from index `turn`
 * on. Null when nothing shows which of its rows belong to the aside.
 */
function findWindowJoin(
  shown: readonly BtwAsideTranscriptTurn[],
  pending: readonly BtwAsideTranscriptTurn[],
  messages: readonly Message[],
): { turn: number; row: number } | null {
  const shownIndexes = new Map(shown.map((turn, index) => [turn.id, index]));
  const prompts: Array<{ row: number; text: string }> = [];
  for (const [row, message] of messages.entries()) {
    for (const turn of getRowTurns(message, "")) {
      const index = getMessageId(message)
        ? shownIndexes.get(turn.id)
        : undefined;
      if (index !== undefined) return { turn: index, row };
      if (turn.role === "user") prompts.push({ row, text: turn.text });
    }
  }

  // No shared ID: a provider can rename its live rows once they are saved, and
  // before the first join there is only the submitted text to go by. A prompt
  // matching nothing belongs to the parent, which may have been an aside too.
  const shownPrompts = shown.flatMap((turn, index) =>
    turn.role === "user" ? [{ index, text: turn.text }] : [],
  );
  for (const [position, prompt] of prompts.entries()) {
    // The window runs to the end, so it holds every shown prompt after the one
    // it starts at. That picks the right one among repeated requests.
    const reachable = shownPrompts.slice(
      Math.max(0, shownPrompts.length - (prompts.length - position)),
    );
    const match = reachable.find((item) =>
      isSameRequest(item.text, prompt.text),
    );
    if (match) return { turn: match.index, row: prompt.row };
    if (pending.some((turn) => isSameRequest(turn.text, prompt.text))) {
      return { turn: shown.length, row: prompt.row };
    }
  }
  return null;
}

export interface BtwTranscriptPage {
  messages: Message[];
  /** The cursor whose row this page was asked to follow. */
  requestedCursor: BtwTranscriptCursor | undefined;
  /** The server missed the cursor and answered with its newest window. */
  replacesWindow: boolean;
}

/**
 * Join one bounded read of an aside session to the turns already shown. Turns
 * older than the page stay, and the page decides everything after them.
 *
 * Null when the page cannot be joined: the prompt has not been saved yet, or
 * a replacement window shares nothing with the shown turns.
 */
export function joinBtwTranscriptPage(
  current: readonly BtwAsideTranscriptTurn[],
  { messages, requestedCursor, replacesWindow }: BtwTranscriptPage,
): {
  turns: BtwAsideTranscriptTurn[];
  cursor: BtwTranscriptCursor | undefined;
} | null {
  const shown = current.filter((turn) => !turn.pending);
  let pending = current.filter((turn) => turn.pending);
  // A session with no saved transcript yet is answered whole, cursor or not.
  const continuesCursor =
    requestedCursor !== undefined &&
    !replacesWindow &&
    !messages.some(
      (message) => getMessageId(message) === requestedCursor.messageId,
    );
  const join = continuesCursor
    ? { turn: requestedCursor.turnCount, row: 0 }
    : findWindowJoin(shown, pending, messages);
  if (!join) return null;

  const turns = shown.slice(0, join.turn);
  const replacedPrompts = shown
    .slice(join.turn)
    .filter((turn) => turn.role === "user");
  const pageTurns = messages
    .slice(join.row)
    .flatMap((message, index) =>
      getRowTurns(
        message,
        `message-${requestedCursor?.messageId ?? "tail"}-${index}`,
      ),
    );
  for (const turn of pageTurns) {
    const known = turns.findIndex((item) => item.id === turn.id);
    if (known >= 0) {
      turns[known] = turn;
      continue;
    }
    turns.push(turn);
    if (turn.role !== "user") continue;
    const replaced = replacedPrompts.findIndex(
      (item) => item.id === turn.id || isSameRequest(item.text, turn.text),
    );
    if (replaced >= 0) {
      replacedPrompts.splice(replaced, 1);
      continue;
    }
    // Prompts are saved in the order they were sent, so this one also settles
    // any earlier pending prompt: that one never reached the provider.
    const sent = pending.findIndex((item) =>
      isSameRequest(item.text, turn.text),
    );
    pending = pending.slice(Math.max(0, sent) + 1);
  }
  return {
    turns: [...turns, ...pending],
    cursor:
      getBtwTranscriptCursor(messages, turns) ??
      (continuesCursor ? requestedCursor : undefined),
  };
}

export function getBtwRequestFromMessages(messages: Message[]): string | null {
  return (
    messages
      .filter((message) => isUserRole(message))
      .flatMap(getBtwSideRequests)
      .at(-1) ?? null
  );
}
