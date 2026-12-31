import {
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import {
  type AsyncQuestionRecord,
  questionStorageKey,
  updateQuestionRecord,
} from "../lib/asyncQuestionRecords";
import { useSessionCollectionRecord } from "../lib/clientSummaryStore";
import {
  answerInDraft,
  answerWorker,
  quotedQuestion,
  shortSessionId,
  type WorkerAsk,
} from "../lib/workerQuestions";
import {
  readWorkerReply,
  type WorkerReply,
  writeWorkerReply,
} from "../lib/workerReplyStorage";
import type { DraftControls } from "./useDraftPersistence";
import { useBossStanding } from "./useProjectBosses";
import { useDirectAnswers } from "./useWorkerQuestion";

/** The page's composer while it replies to a session under this boss. */
export interface WorkerReplyMode {
  ask: WorkerAsk;
  send(text: string): void;
  cancel(): void;
}

/**
 * Lends the page's composer to one reply. The boss's draft is put aside at the
 * start and is back as soon as the reply is sent or given up; the composer
 * itself, and so typing in it, is the same throughout.
 */
export function useWorkerReply({
  sourceKey,
  sessionId,
  draftControlsRef,
  suspended = false,
}: {
  sourceKey: string;
  sessionId: string;
  draftControlsRef: RefObject<DraftControls | null>;
  /** The composer shows another draft than the page's own for now. */
  suspended?: boolean;
}) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const notify = useDirectAnswers();
  const [reply, setReply] = useState(() =>
    readWorkerReply(sourceKey, sessionId),
  );
  const session = useSessionCollectionRecord(reply?.ask.sessionId ?? null);
  const record = useCallback(
    (questionId: string, patch: Partial<AsyncQuestionRecord>) =>
      updateQuestionRecord(
        questionStorageKey(sourceKey, sessionId),
        questionId,
        patch,
      ),
    [sourceKey, sessionId],
  );
  const change = useCallback(
    (next: WorkerReply | null, draft: string) => {
      writeWorkerReply(sourceKey, sessionId, next);
      setReply(next);
      draftControlsRef.current?.setDraft(draft);
    },
    [sourceKey, sessionId, draftControlsRef],
  );
  /** Puts what was typed on the question's card, and the draft back. */
  const setAside = useCallback(
    ({ ask, questionId }: WorkerReply, draft: string) => {
      const answer = answerInDraft(draft, ask.question);
      record(questionId, {
        quoted: false,
        ...(answer ? { draft: answer } : {}),
      });
    },
    [record],
  );

  const current = useRef(reply);
  current.current = reply;
  /** Ends the reply; false when there is none, or no composer to clear. */
  const release = useCallback(() => {
    const known = current.current;
    const controls = draftControlsRef.current;
    if (!known || !controls || suspended) return false;
    current.current = null;
    setAside(known, controls.getDraft());
    change(null, known.held);
    return true;
  }, [change, draftControlsRef, setAside, suspended]);
  // One kept over a reload, or one whose session has left the boss since.
  const standing = useBossStanding(sessionId, reply?.ask.sessionId);
  const releaseGone = () => {
    if (reply && standing === "gone" && release())
      showToast(
        t("workerReplyEnded", { session: shortSessionId(reply.ask.sessionId) }),
        "info",
      );
  };
  // After every render, because the composer may appear later than the news.
  useEffect(releaseGone);
  const start = useCallback(
    (ask: WorkerAsk, questionId: string) => {
      const controls = draftControlsRef.current;
      if (!controls) return;
      const known = current.current;
      const typed = controls.getDraft();
      if (known && known.questionId !== questionId) setAside(known, typed);
      const draft = quotedQuestion(ask.question);
      change({ ask, questionId, held: known ? known.held : typed }, draft);
      // Now, not after a frame: the next key may come first.
      controls.focus?.({ preventScroll: true });
      controls.setSelectionRange?.(draft.length, draft.length);
    },
    [change, draftControlsRef, setAside],
  );

  const mode: WorkerReplyMode | null = reply && {
    ask: reply.ask,
    send(text) {
      const { ask, questionId, held } = reply;
      const answer = answerInDraft(text, ask.question);
      if (!answer) {
        draftControlsRef.current?.setDraft(text);
        showToast(t("workerReplyEmpty"), "info");
        return;
      }
      if (standing !== "under") {
        draftControlsRef.current?.setDraft(text);
        if (standing === "gone") releaseGone();
        else showToast(t("workerReplyUnchecked"), "info");
        return;
      }
      const name = shortSessionId(ask.sessionId);
      change(null, held);
      const working =
        session?.activity === "in-turn" ||
        session?.activity === "waiting-input";
      answerWorker(ask, answer, { working, notify }).then(
        () => {
          record(questionId, {
            answer,
            elsewhere: false,
            quoted: false,
            draft: "",
            seen: true,
          });
          showToast(t("workerReplySent", { session: name, answer }), "success");
        },
        () => {
          record(questionId, { quoted: false, draft: answer });
          showToast(t("workerReplyFailed", { session: name }), "error");
        },
      );
    },
    cancel() {
      release();
      draftControlsRef.current?.focus?.({ preventScroll: true });
    },
  };
  return { mode, start, release };
}
