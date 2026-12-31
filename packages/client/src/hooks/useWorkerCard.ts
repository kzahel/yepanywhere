import type { UserQuestionAnswers } from "@yep-anywhere/shared";
import { requestQuestionKey } from "@yep-anywhere/shared/transcript/requestQuestions";
import { targetPointer } from "@yep-anywhere/shared/transcript/askPointers";
import type { YaAskTarget } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { useContext, useEffect } from "react";
import { api } from "../api/client";
import { useAsyncQuestions } from "../contexts/AsyncQuestionsContext";
import { BossSessionLinksContext } from "../contexts/BossSessionLinksContext";
import { WorkerReplyContext } from "../contexts/WorkerReplyContext";
import { isQuestionAnswered } from "../lib/asyncQuestionRecords";
import type { AsyncQuestion } from "../lib/asyncQuestions";
import type { BossSessionLink } from "../lib/bossSessionLinks";
import {
  useClientSummarySourceKey,
  useSessionCollectionRecord,
} from "../lib/clientSummaryStore";
import {
  answerWorker,
  answerWorkerRequest,
  isOpenInSession,
  loadWorkerQuestion,
  requestQuestions,
  type WorkerAsk,
  type WorkerQuestion,
} from "../lib/workerQuestions";
import type { InputRequest } from "../types";
import { useDirectAnswers, useWorkerQuestion } from "./useWorkerQuestion";

/** A question card whose answer goes to the session that asked. */
export interface WorkerCard {
  link: BossSessionLink;
  target: YaAskTarget;
  /** The boss's words, or the session's own where the boss gave none. */
  title: string;
  options: readonly string[];
  /** The session's words could not be read, and the boss gave none. */
  unavailable: boolean;
  /** A request with parts, choices or a secret that one line cannot answer. */
  form?: InputRequest;
  deliver(answer: string): Promise<boolean>;
  deliverForm(
    request: InputRequest,
    answers: UserQuestionAnswers,
  ): Promise<void>;
  /** Lets the session go on without an answer. */
  skipForm(request: InputRequest): Promise<void>;
  /** Replies in the page's composer, or on the card where that is taken. */
  quote(): void;
}

/** A request that one text answers. */
function singleQuestion(request: InputRequest) {
  const [question, ...others] = requestQuestions(request);
  return question &&
    !others.length &&
    !question.isSecret &&
    !question.multiSelect
    ? question
    : undefined;
}

function askOf(
  question: AsyncQuestion,
  link: BossSessionLink,
  original: WorkerQuestion | undefined,
): WorkerAsk | undefined {
  const pointer = question.target && targetPointer(question.target);
  if (!pointer || (question.wordless && !original)) return undefined;
  const request = original?.request;
  const asked = request && singleQuestion(request);
  return {
    sessionId: link.sessionId,
    projectId: link.projectId,
    ...(link.title ? { sessionTitle: link.title } : {}),
    pointer,
    question: original?.parts[0]?.title ?? question.title,
    ...(request && asked
      ? {
          request: {
            id: request.id,
            key: requestQuestionKey(asked) ?? asked.question,
            multiSelect: false,
          },
        }
      : {}),
  };
}

/**
 * Null for a question of the page's own session, and for one that names a
 * session outside this boss's roster: a transcript must not send the user's
 * answers anywhere the user has not put under it.
 */
export function useWorkerCard(question: AsyncQuestion): WorkerCard | null {
  const state = useAsyncQuestions()!;
  const links = useContext(BossSessionLinksContext)?.links;
  const startReply = useContext(WorkerReplyContext);
  const notify = useDirectAnswers();
  const sourceKey = useClientSummarySourceKey();
  const { target } = question;
  const link = target && links?.byId(target.sessionId);
  const session = useSessionCollectionRecord(link?.sessionId ?? null);
  const saved = state.records[question.id];
  const answered = isQuestionAnswered(saved) && !saved?.quoted;
  const isOpen = isOpenInSession(session, target?.ask);
  // An older server cannot read around a message, but has always told of a
  // request, and that is what answering one takes.
  const readable = notify || target?.requestId !== undefined;
  const { question: original, failed } = useWorkerQuestion(
    link?.sessionId,
    target,
    {
      enabled: readable && !answered,
      // Read again when the session no longer lists it, or its request changes.
      version: target?.ask
        ? String(isOpen !== false)
        : `${session?.activity} ${session?.pendingInputType}`,
    },
  );
  const elsewhere =
    link && !answered && state.submittingId !== question.id
      ? (original?.answer ?? (original?.settled ? "" : undefined))
      : undefined;
  const { update } = state;
  useEffect(() => {
    if (elsewhere !== undefined)
      update(question.id, {
        answer: elsewhere,
        elsewhere: true,
        quoted: false,
        seen: true,
      });
  }, [elsewhere, question.id, update]);
  if (!target || !link) return null;
  const ask = askOf(question, link, original);
  const words = original?.parts[0];
  const wordless = question.wordless === true;
  const request = original?.request;
  const form = request && !singleQuestion(request) ? request : undefined;
  return {
    link,
    target,
    title: wordless ? (words?.title ?? question.title) : question.title,
    options: wordless ? (words?.options ?? []) : question.options,
    unavailable:
      (wordless && !words && (failed === true || !readable)) ||
      // Its request must be known to be answered.
      (target.requestId !== undefined && !original && failed === true),
    ...(form ? { form } : {}),
    async deliver(answer) {
      // Answered before it was read: only its own words close it there.
      const known =
        original ??
        (readable
          ? await loadWorkerQuestion(sourceKey, link.sessionId, target, {
              context: notify,
            }).catch(() => undefined)
          : undefined);
      const ask = askOf(question, link, known);
      if (!ask || (target.requestId && !ask.request)) return false;
      await answerWorker(ask, answer, {
        working:
          session?.activity === "in-turn" ||
          session?.activity === "waiting-input",
        notify,
      });
      return true;
    },
    async deliverForm(asked, answers) {
      const said = Object.values(answers).flat().join("; ");
      const secret = requestQuestions(asked).some(({ isSecret }) => isSecret);
      const shown = secret ? "(secret)" : said;
      await answerWorkerRequest(
        { sessionId: link.sessionId, pointer: ask!.pointer },
        asked.id,
        answers,
        shown,
        notify,
      );
      // The session's own news of it may have come first.
      update(question.id, {
        answer: shown,
        elsewhere: false,
        draft: "",
        seen: true,
      });
    },
    async skipForm({ id }) {
      await api.respondToInput(link.sessionId, id, "deny");
      update(question.id, { answer: "", elsewhere: true, seen: true });
    },
    quote() {
      if (
        startReply &&
        ask &&
        (original || !notify) &&
        (!target.requestId || ask.request)
      )
        state.quote(question, () => startReply(ask, question.id));
      else state.open(question);
    },
  };
}
