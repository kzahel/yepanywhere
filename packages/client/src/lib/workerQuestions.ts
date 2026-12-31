import type {
  AskContext,
  InputRequest,
  UserQuestionAnswers,
} from "@yep-anywhere/shared";
import {
  type AskPointer,
  targetPointer,
} from "@yep-anywhere/shared/transcript/askPointers";
import { quoteReplyKey } from "@yep-anywhere/shared/transcript/quoteReplies";
import {
  formatAskLocator,
  type YaAskTarget,
} from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { api, fetchJSON } from "../api/client";
import { quoteMarkdown } from "./commentAnchors";
import type { QuestionTarget } from "./asyncQuestions";
import type { SessionCollectionRecord } from "./clientSummaryCollections";
import { ASK_PARAM } from "./sessionNavigationState";
import { shouldRetryWithResume } from "./sessionComposerSendDecisions";

/**
 * Questions of the sessions under a boss, read and answered from the boss's
 * page. Contract: topics/project-boss.md.
 */

interface QuestionPart {
  title: string;
  options: string[];
}

/** One question as its own session asked it. */
export interface WorkerQuestion {
  /** Rendered prose of the message that asks, without its questions. */
  html: string;
  /** What the agent said before, when that message only asks. */
  earlier?: string;
  /** One for a question in the text; a request can have several. */
  parts: QuestionPart[];
  /** What it has been answered since. */
  answer?: string;
  /** The harness's request, while it still waits. */
  request?: InputRequest;
  /** The request it names waits no longer. */
  settled?: true;
}

interface RequestQuestion {
  id?: string;
  question: string;
  options?: { label: string }[];
  multiSelect?: boolean;
  isSecret?: boolean;
}

export const requestQuestions = (request: InputRequest): RequestQuestion[] =>
  (request.toolInput as { questions?: RequestQuestion[] } | undefined)
    ?.questions ?? [];

async function readWorkerQuestion(
  sessionId: string,
  { ask, requestId }: YaAskTarget,
  canReadContext: boolean,
): Promise<WorkerQuestion> {
  const query = new URLSearchParams({
    ...(ask ? { around: ask.messageId } : {}),
    before: "2",
    after: "0",
  });
  const readContext = () =>
    fetchJSON<AskContext>(
      `/sessions/${encodeURIComponent(sessionId)}/ask-context?${query}`,
    );
  const said = ({ messages }: AskContext) => {
    const html = messages.find(({ matched }) => matched)?.html ?? "";
    const earlier = messages
      .filter(({ matched, role }) => !matched && role === "agent")
      .at(-1)?.text;
    return { html, ...(!html && earlier ? { earlier } : {}) };
  };
  if (ask) {
    const context = await readContext();
    const question = context.messages
      .find(({ matched }) => matched)
      ?.questions?.find(({ index }) => index === ask.index);
    if (!question) throw new Error("The message has no such question");
    const { title, options, answer } = question;
    return {
      ...said(context),
      parts: [{ title, options }],
      ...(answer === undefined ? {} : { answer }),
    };
  }
  const { request } = await api.getPendingInputRequest(sessionId);
  if (!request || request.id !== requestId)
    return { html: "", parts: [], settled: true };
  // The question itself is enough where its session's text cannot be read.
  const context = canReadContext
    ? await readContext().catch(() => undefined)
    : undefined;
  return {
    ...(context ? said(context) : { html: "" }),
    parts: requestQuestions(request).map(({ question, options }) => ({
      title: question,
      options: options?.map(({ label }) => label) ?? [],
    })),
    request,
  };
}

const MAX_KEPT = 50;
const kept = new Map<
  string,
  { version: string | undefined; question: Promise<WorkerQuestion> }
>();

/**
 * Reads a question once and keeps it. Another `version` reads it again; none
 * takes whatever is kept. `context` says whether the server can read what was
 * said before a request.
 */
export function loadWorkerQuestion(
  sourceKey: string,
  sessionId: string,
  target: YaAskTarget,
  { version, context }: { version?: string; context: boolean },
): Promise<WorkerQuestion> {
  const key = JSON.stringify([sourceKey, sessionId, targetPointer(target)]);
  const known = kept.get(key);
  if (known && (version === undefined || version === known.version))
    return known.question;
  const question = readWorkerQuestion(sessionId, target, context);
  const entry = { version, question };
  kept.delete(key);
  kept.set(key, entry);
  if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
  // The next look tries again.
  question.catch(() => {
    if (kept.get(key) === entry) kept.delete(key);
  });
  return question;
}

type Previews = Pick<SessionCollectionRecord, "asyncQuestions">;

const previewOf = (record: Previews | undefined, ask: YaAskTarget["ask"]) =>
  record?.asyncQuestions?.questions.find(
    ({ messageId, index }) =>
      messageId === ask?.messageId && index === ask.index,
  );

/** Undefined where the session's list does not say. */
export function isOpenInSession(
  record: Previews | undefined,
  ask: YaAskTarget["ask"],
): boolean | undefined {
  if (!ask || !record?.asyncQuestions) return undefined;
  if (previewOf(record, ask)) return true;
  return record.asyncQuestions.omitted ? undefined : false;
}

/** Adds what finds the question where its live row has another id. */
export function questionTarget(
  ask: NonNullable<YaAskTarget["ask"]>,
  record: Previews | undefined,
): QuestionTarget {
  const preview = previewOf(record, ask);
  const askedAtMs = Date.parse(preview?.askedAt ?? "");
  return {
    ...ask,
    ...(preview ? { title: preview.title } : {}),
    ...(preview?.askFingerprint
      ? { askFingerprint: preview.askFingerprint }
      : {}),
    ...(Number.isFinite(askedAtMs) ? { askedAtMs } : {}),
  };
}

/** The question's spot in its session; a request is at the session's end. */
export function questionPath(path: string, { ask }: YaAskTarget): string {
  return ask
    ? `${path}?${new URLSearchParams({ tailTurns: "32", [ASK_PARAM]: formatAskLocator(ask) })}`
    : path;
}

export const shortSessionId = (sessionId: string) => sessionId.slice(0, 8);

/** All that sending an answer takes, so a reload can keep it. */
export interface WorkerAsk {
  sessionId: string;
  projectId: string;
  sessionTitle?: string;
  pointer: AskPointer;
  /** In the session's own words, which is what its question is found by. */
  question: string;
  /** Set for a request, which takes its answer under this key. */
  request?: { id: string; key: string; multiSelect: boolean };
}

const QUOTE = /^(?: {0,3}>.*(?:\n|$))+/;

/** What a draft that starts with the quoted question says beside it. */
export function answerInDraft(draft: string, question: string): string {
  const quote = QUOTE.exec(draft)?.[0];
  const quoted = quote?.replace(/^ {0,3}> ?/gm, "") ?? "";
  return (
    quote && quoteReplyKey(quoted) === quoteReplyKey(question)
      ? draft.slice(quote.length)
      : draft
  ).trim();
}

export const quotedQuestion = (question: string) =>
  `${quoteMarkdown(question)}\n\n`;

/** Tells the session's boss with its next message; the answer needs no boss. */
function tellBoss(
  { sessionId, pointer }: Pick<WorkerAsk, "sessionId" | "pointer">,
  answer: string,
) {
  fetchJSON(`/sessions/${encodeURIComponent(sessionId)}/project-boss/answers`, {
    method: "POST",
    body: JSON.stringify({ pointer, answer }),
  }).catch(() => {});
}

export async function answerWorkerRequest(
  ask: Pick<WorkerAsk, "sessionId" | "pointer">,
  requestId: string,
  answers: UserQuestionAnswers,
  said: string,
  notify: boolean,
): Promise<void> {
  await api.respondToInput(ask.sessionId, requestId, "approve", answers);
  if (notify) tellBoss(ask, said);
}

/** Sends the user's answer to the session that asked, as if typed there. */
export async function answerWorker(
  ask: WorkerAsk,
  answer: string,
  { working, notify }: { working: boolean; notify: boolean },
): Promise<void> {
  const { request, sessionId } = ask;
  if (request)
    return answerWorkerRequest(
      ask,
      request.id,
      { [request.key]: request.multiSelect ? [answer] : answer },
      answer,
      notify,
    );
  const text = `${quotedQuestion(ask.question)}${answer}`;
  const now = Date.now();
  const tempId = `temp-${now}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    await api.queueMessage(
      sessionId,
      text,
      undefined,
      undefined,
      tempId,
      undefined,
      undefined,
      now,
      { composition: {}, deliveryIntent: working ? "steer" : "direct" },
    );
  } catch (error) {
    if (!shouldRetryWithResume(error)) throw error;
    await api.resumeSession(
      ask.projectId,
      sessionId,
      text,
      {},
      undefined,
      tempId,
      now,
    );
  }
  if (notify) tellBoss(ask, answer);
}
