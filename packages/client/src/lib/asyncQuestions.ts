import { turnSpeaker } from "@yep-anywhere/shared/transcript/turnSender";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import {
  getMessageId,
  type Message,
} from "@yep-anywhere/shared/transcript/message";
import {
  directAnswersInTurn,
  targetAnswerKey,
} from "@yep-anywhere/shared/transcript/askPointers";
import {
  collectQuoteReplies,
  quoteReplyKey,
} from "@yep-anywhere/shared/transcript/quoteReplies";
import { contentBlocksText } from "@yep-anywhere/shared/transcript/slashCommandBodies";
import {
  parseYaAskBlocks,
  questionTurnText,
  askFingerprint,
  QUESTION_PREVIEW_TITLE_LIMIT,
  type YaAskBlock,
  type YaAskMode,
  type YaAskTarget,
  yaAskTitle,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { parseTimestampMs } from "./messageAge";

export interface AsyncQuestion {
  id: string;
  messageId: string;
  renderId: string;
  index: number;
  title: string;
  options: readonly string[];
  /** `blocking` when the agent stopped for the answer. */
  mode: YaAskMode;
  /** One of the `[YA-ASK]` blocks in a message that says more than it. */
  embedded?: true;
  askFingerprint?: string;
  /** The question of another session that a boss passes on here. */
  target?: YaAskTarget;
  /** It leaves its words to that question; `title` only stands in for them. */
  wordless?: true;
  age: number;
  /** When the question's message was recorded, when known. */
  askedAtMs?: number;
  /**
   * The session's last activity, for a server preview that lacks the
   * question's own time. The question is at least this old.
   */
  sessionActivityMs?: number;
  answer?: string;
}

export type QuestionTarget = Pick<
  AsyncQuestion,
  "messageId" | "index" | "askedAtMs" | "askFingerprint"
> & {
  title?: string;
};

/** Antigravity's log names a planner step at creation. Its live transcript
 * timestamps the first chunk of a row that can span multiple planner steps.
 * Indexes are local to those different containers. */
export function findQuestionTarget(
  questions: readonly AsyncQuestion[],
  target: QuestionTarget,
) {
  const exact = questions.find(
    (q) => q.messageId === target.messageId && q.index === target.index,
  );
  const { title, askedAtMs } = target;
  if (exact || !title) return exact;
  if (target.messageId.startsWith("grok-chat-")) {
    const matches = questions.filter(
      (q) =>
        q.title.slice(0, QUESTION_PREVIEW_TITLE_LIMIT) === title &&
        (target.askFingerprint
          ? askFingerprint(q) === target.askFingerprint
          : q.index === target.index),
    );
    return matches.length === 1 ? matches[0] : undefined;
  }
  if (askedAtMs === undefined) return exact;
  const conversation = /^([^:]+):step-\d+:text$/.exec(target.messageId)?.[1];
  if (!conversation) return;
  const matches = questions.filter(
    (q) =>
      q.embedded &&
      q.messageId.startsWith(conversation + ":") &&
      /^[^:]+:[^:]+:\d+$/.test(q.messageId) &&
      q.askedAtMs !== undefined &&
      Math.abs(q.askedAtMs - askedAtMs) <= 120_000 &&
      q.title.slice(0, QUESTION_PREVIEW_TITLE_LIMIT) === title &&
      (target.askFingerprint
        ? askFingerprint(q) === target.askFingerprint
        : q.index === target.index),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

/**
 * A question this old stops reminding even when no turns follow it, as in a
 * session left idle; turns alone never age it there.
 */
export const QUESTION_REMINDER_MAX_AGE_MS = 3 * 24 * 60 * 60 * 1000;

/** Time since the question was asked (or, failing that, last activity). */
export function getQuestionElapsedMs(
  question: Pick<AsyncQuestion, "askedAtMs" | "sessionActivityMs">,
  nowMs: number,
): number | undefined {
  const since = question.askedAtMs ?? question.sessionActivityMs;
  return since === undefined ? undefined : Math.max(0, nowMs - since);
}

export type QuestionReminderStage = "recent" | "quiet" | "retired";

export function getQuestionReminderThresholds(turns: number) {
  return {
    countTurns: turns,
    countEdits: Math.round((turns * 160) / 3),
    overflowTurns: Math.ceil((turns * 8) / 3),
    overflowEdits: turns * 200,
  };
}

export function getQuestionReminderStage(
  turns: number,
  edits: number,
  reminderTurns = 3,
  elapsedMs?: number,
): QuestionReminderStage {
  if (elapsedMs !== undefined && elapsedMs >= QUESTION_REMINDER_MAX_AGE_MS)
    return "retired";
  const limits = getQuestionReminderThresholds(reminderTurns);
  if (turns >= limits.overflowTurns || edits >= limits.overflowEdits)
    return "retired";
  if (turns >= limits.countTurns || edits >= limits.countEdits) return "quiet";
  return "recent";
}

const MAX_TURN_ANSWER = 500;

type PlacedAsk = YaAskBlock & { blockIndex: number };
const NO_ASKS: readonly PlacedAsk[] = [];
/** A saved message keeps its object while new ones stream in. */
const asksOf = new WeakMap<Message, readonly PlacedAsk[]>();

/** A message's `[YA-ASK]` blocks, each with the content block it is in. */
function textAsks(message: Message): readonly PlacedAsk[] {
  const known = asksOf.get(message);
  if (known) return known;
  const content = message.message?.content ?? message.content;
  const asks =
    typeof content === "string"
      ? parseYaAskBlocks(content).map((ask) => ({ ...ask, blockIndex: 0 }))
      : Array.isArray(content)
        ? content.flatMap((block, blockIndex) =>
            block?.type === "text" && typeof block.text === "string"
              ? parseYaAskBlocks(block.text).map((ask) => ({
                  ...ask,
                  blockIndex,
                }))
              : [],
          )
        : [];
  asksOf.set(message, asks.length ? asks : NO_ASKS);
  return asks;
}

type AskedHere = Pick<
  AsyncQuestion,
  "index" | "title" | "options" | "mode" | "embedded" | "target" | "wordless"
>;

/**
 * What a text item's message asks in it. Codex's own questions come first and
 * the text's after them, as the server numbers them.
 */
function questionsIn(message: Message, blockIndex: number): AskedHere[] {
  const native =
    message.codexAgentMessageDelivery === "async"
      ? (message.codexAsyncQuestions ?? [])
      : [];
  const asks = textAsks(message);
  if (!native.length && !asks.length) return [];
  return [
    ...native.map((question, index) => ({
      index,
      title: question.title,
      options: question.options ?? [],
      mode: "async" as const,
    })),
    ...asks.flatMap(({ blockIndex: at, ...ask }, index) =>
      at === blockIndex
        ? [
            {
              ...ask,
              index: native.length + index,
              title: yaAskTitle(ask),
              embedded: true as const,
              ...(ask.title ? {} : { wordless: true as const }),
            },
          ]
        : [],
    ),
  ];
}

/**
 * The questions in a session's text, oldest first. A quote reply answers the
 * latest question with its title; any later user turn answers a blocking one,
 * because the agent had stopped for the user. One passed on from another
 * session is answered there, which YA's note to this boss then says.
 */
export function collectAsyncQuestions(
  items: readonly RenderItem[],
): AsyncQuestion[] {
  const questions: AsyncQuestion[] = [];
  const seen = new Set<string>();
  const turns = new Set<string>();
  const replies = new Map<string, string>();
  const directAnswers = new Map<string, string>();
  let nextTurn = "";
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i]!;
    if (item.type === "user_prompt") {
      const text = contentBlocksText(item.content);
      if (!item.isSubagent)
        for (const [key, answer] of directAnswersInTurn(text))
          if (!directAnswers.has(key)) directAnswers.set(key, answer);
      const speaker = item.isSubagent
        ? undefined
        : turnSpeaker(item.sourceMessages);
      const promptText = speaker && questionTurnText(text);
      if (promptText === undefined) continue;
      if (speaker === "user") {
        turns.add(item.id);
        nextTurn = promptText;
      }
      if (turns.size < 32)
        for (const [key, answer] of collectQuoteReplies(promptText))
          if (!replies.has(key)) replies.set(key, answer);
    }
    if (item.type !== "text" || item.isSubagent) continue;
    for (const message of item.sourceMessages) {
      const messageId = getMessageId(message);
      if (!messageId) continue;
      for (const question of questionsIn(
        message,
        item.sourceBlockIndex,
      ).reverse()) {
        const id = JSON.stringify([messageId, question.index]);
        if (seen.has(id)) continue;
        seen.add(id);
        const key = quoteReplyKey(question.title);
        const quoted = turns.size < 32 ? replies.get(key) : undefined;
        const directKey = question.target && targetAnswerKey(question.target);
        const answer =
          (directKey && directAnswers.get(directKey)) ??
          quoted ??
          (question.mode === "blocking" && !question.target && turns.size > 0
            ? nextTurn.trim().slice(0, MAX_TURN_ANSWER)
            : undefined);
        replies.delete(key);
        const askedAtMs = parseTimestampMs(message.timestamp);
        questions.push({
          ...question,
          id,
          messageId,
          renderId: item.id,
          age: turns.size,
          ...(askedAtMs === null ? {} : { askedAtMs }),
          ...(answer === undefined ? {} : { answer }),
        });
      }
    }
  }
  return questions.reverse();
}
