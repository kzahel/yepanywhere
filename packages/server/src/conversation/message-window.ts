import {
  MAX_TEXT_LENGTH,
  type ActivityState,
} from "@yep-anywhere/shared/conversation-snapshot";
import {
  getMessageId,
  messageHasId,
  type Message,
} from "@yep-anywhere/shared/transcript/message";
import {
  collectQuoteReplies,
  quoteReplyKey,
} from "@yep-anywhere/shared/transcript/quoteReplies";
import { turnSpeaker } from "@yep-anywhere/shared/transcript/turnSender";
import {
  directAnswersInTurn,
  targetAnswerKey,
} from "@yep-anywhere/shared/transcript/askPointers";
import {
  type AskLocator,
  QUESTION_PREVIEW_TITLE_LIMIT,
  questionTurnText,
  type YaAskBlock,
  yaAskBlocksInContent,
  yaAskTitle,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { BoundedAdmission } from "../lib/boundedAdmission.js";
import { senderOf } from "../sessions/delivered-turn-senders.js";
import {
  type VisibleMessageText,
  visibleMessageText,
} from "../sessions/message-text.js";
import type { OpenConversationSource } from "./conversation-subscriptions.js";

/**
 * The messages around one, by the transcript's own message ids. Conversation
 * snapshots join a turn's rows into one agent message under an id of its own,
 * so a question's `messageId` cannot be found there.
 */
export interface MessageWindowQuery {
  /** Absent takes the agent's latest message. */
  around?: string;
  before: number;
  after: number;
  /**
   * The question at `around` as its session's preview names it. A live owner
   * can give the row another id than its log, which the preview was read from.
   */
  preview?: { title: string };
}

/** One question in a message, and the reply it has had. */
interface WindowQuestion {
  index: AskLocator["index"];
  title: string;
  options: string[];
  mode: YaAskBlock["mode"];
  answer?: string;
}

interface WindowMessage {
  id: string;
  role: "user" | "agent";
  createdAt: string | null;
  text: string;
  truncated: boolean;
  /** Only on the message asked for. */
  questions?: WindowQuestion[];
}

export interface MessageWindow {
  activity: ActivityState;
  /** Id of the message asked for, as this read names it. */
  matchedId: string;
  messages: WindowMessage[];
  earlier: boolean;
  later: boolean;
  earlierOutsideScope: "yes" | "no" | "unknown";
  compactions: number;
}

/** How far back to look: what conversation reads take by default, then all. */
const SCOPES = [2, 20];
const ADMISSION = { running: 2, waiting: 16, perOwner: 4 };
const MAX_ANSWER = 500;

type AskedQuestion = Omit<WindowQuestion, "answer"> &
  Pick<YaAskBlock, "target">;

/** Codex's own questions come first, then the text's, as previews count them. */
function questionsOf(message: Message): AskedQuestion[] {
  // A user can quote a question or paste one, but asks none.
  if (message.type !== "assistant") return [];
  const native =
    message.codexAgentMessageDelivery === "async"
      ? (message.codexAsyncQuestions ?? [])
      : [];
  const blocks = yaAskBlocksInContent(
    message.message?.content ?? message.content,
  );
  return [
    ...native.map(({ title, options }) => ({
      title,
      options: [...(options ?? [])],
      mode: "async" as const,
    })),
    ...blocks.map((block) => ({
      title: yaAskTitle(block),
      options: block.options,
      mode: block.mode,
      ...(block.target ? { target: block.target } : {}),
    })),
  ].map((question, index) => ({ index, ...question }));
}

/** What a message says. One of Codex's can hold a question and no text. */
function said(message: Message): VisibleMessageText | null {
  const { type } = message;
  const visible = type ? visibleMessageText({ ...message, type }) : null;
  if (visible || type !== "assistant") return visible;
  const id = getMessageId(message);
  return id && questionsOf(message).length
    ? { id, text: "", role: "assistant", timestamp: message.timestamp }
    : null;
}

/**
 * The questions of the message at `at`, with the replies they have had. It
 * reads back from the newest message, by the rules a session's page has for its
 * cards (`collectAsyncQuestions` in the client): the latest reply counts, and
 * only for the latest question with its title.
 */
function answeredQuestions(
  messages: readonly Message[],
  at: number,
  delivered: (message: Message) => boolean,
): WindowQuestion[] {
  const replies = new Map<string, string>();
  const directAnswers = new Map<string, string>();
  let nextTurn: string | undefined;
  const hear = (message: Message) => {
    const { text } = said(message)!;
    for (const [key, answer] of directAnswersInTurn(text))
      if (!directAnswers.has(key)) directAnswers.set(key, answer);
    const speaker = turnSpeaker([message], delivered(message));
    const turn = speaker && questionTurnText(text);
    if (turn === undefined) return;
    if (speaker === "user") nextTurn = turn.trim();
    for (const [key, answer] of collectQuoteReplies(turn))
      if (!replies.has(key)) replies.set(key, answer);
  };
  const settle = ({ target, ...question }: AskedQuestion): WindowQuestion => {
    const key = quoteReplyKey(question.title);
    const directKey = target && targetAnswerKey(target);
    const answer =
      (directKey && directAnswers.get(directKey)) ??
      replies.get(key) ??
      (question.mode === "blocking" && !target ? nextTurn : undefined);
    replies.delete(key);
    return answer === undefined
      ? question
      : { ...question, answer: answer.slice(0, MAX_ANSWER) };
  };
  let asked: WindowQuestion[] = [];
  for (const message of messages.slice(at).reverse())
    if (message.type === "user") hear(message);
    else asked = questionsOf(message).reverse().map(settle).reverse();
  return messages[at]!.type === "user" ? [] : asked;
}

function findMessage(
  messages: readonly Message[],
  { around, preview }: MessageWindowQuery,
): number {
  if (around === undefined)
    return messages.map((message) => message.type).lastIndexOf("assistant");
  const exact = messages.findIndex((message) => messageHasId(message, around));
  if (exact !== -1 || !preview) return exact;
  const asking = messages.flatMap((message, at) =>
    questionsOf(message).some(
      ({ title }) =>
        title.slice(0, QUESTION_PREVIEW_TITLE_LIMIT) === preview.title,
    )
      ? [at]
      : [],
  );
  // Asked twice, nothing says which one is meant.
  return asking.length === 1 ? asking[0]! : -1;
}

/**
 * Reads a window, or undefined where the message is not in saved history.
 * `sendersOf` names the sessions that sent turns to one, by message id, which a
 * saved transcript does not say.
 */
export function createMessageWindowRead(
  open: OpenConversationSource,
  sendersOf?: (sessionId: string) => ReadonlyMap<string, string>,
) {
  const admission = new BoundedAdmission(ADMISSION);

  const readScope = async (
    sessionId: string,
    query: MessageWindowQuery,
    compactions: number,
    signal: AbortSignal,
  ) => {
    const source = await open(sessionId, () => {}, signal, compactions);
    try {
      const { messages, activity, sourceCoverage } = await source.read(signal);
      const senders = sendersOf?.(sessionId);
      return {
        window: selectWindow(
          messages.filter((message) => !message.isSubagent && said(message)),
          query,
          (message) => {
            const sender = senders && senderOf(message, senders);
            return sender !== undefined && sender !== sessionId;
          },
        ),
        activity,
        earlierOutsideScope: sourceCoverage.earlierOutsideScope,
      };
    } finally {
      source.close();
    }
  };

  return async (
    sessionId: string,
    query: MessageWindowQuery,
    signal: AbortSignal,
  ): Promise<MessageWindow | undefined | "busy"> => {
    const release = await admission.acquire(sessionId, signal);
    if (release === "full") return "busy";
    if (release === "aborted") throw signal.reason;
    try {
      for (const compactions of SCOPES) {
        const { window, ...scope } = await readScope(
          sessionId,
          query,
          compactions,
          signal,
        );
        if (window) return { ...window, ...scope, compactions };
        if (scope.earlierOutsideScope === "no") return undefined;
      }
      return undefined;
    } finally {
      release();
    }
  };
}

function selectWindow(
  messages: readonly Message[],
  query: MessageWindowQuery,
  delivered: (message: Message) => boolean,
) {
  const at = findMessage(messages, query);
  if (at === -1) return undefined;
  const start = Math.max(0, at - query.before);
  const end = Math.min(messages.length, at + query.after + 1);
  const matched = messages[at]!;
  return {
    matchedId: said(matched)!.id,
    earlier: start > 0,
    later: end < messages.length,
    messages: messages.slice(start, end).map((message): WindowMessage => {
      const { id, role, text, timestamp } = said(message)!;
      const cut = [...text.slice(0, MAX_TEXT_LENGTH * 2)];
      const truncated =
        text.length > MAX_TEXT_LENGTH * 2 || cut.length > MAX_TEXT_LENGTH;
      return {
        id,
        role: role === "user" ? "user" : "agent",
        createdAt: timestamp ?? null,
        text: truncated ? cut.slice(0, MAX_TEXT_LENGTH).join("") : text,
        truncated,
        ...(message === matched
          ? { questions: answeredQuestions(messages, at, delivered) }
          : {}),
      };
    }),
  };
}
