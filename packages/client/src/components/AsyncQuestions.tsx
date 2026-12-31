import { LinkableSelectableCard } from "./ui/SelectableCard";
import {
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ProjectPathLinkTarget } from "@yep-anywhere/shared";
import { proseWithoutYaAsks } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { usePublicShareContext } from "../contexts/PublicShareContext";
import { useProjectPathLinkSettings } from "../contexts/ProjectPathLinkSettingsContext";
import { useOptionalSessionMetadata } from "../contexts/SessionMetadataContext";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useAsyncQuestions } from "../contexts/AsyncQuestionsContext";
import { useNamedQuestion } from "../hooks/useNamedQuestion";
import { useWorkerCard, type WorkerCard } from "../hooks/useWorkerCard";
import {
  type AsyncQuestionRecord,
  isQuestionAnswered,
} from "../lib/asyncQuestionRecords";
import { shortSessionId } from "../lib/workerQuestions";
import { useI18n } from "../i18n";
import type { AsyncQuestion } from "../lib/asyncQuestions";
import { annotateIssueMentionsHtml } from "../lib/issueMentionLinks";
import styles from "./AsyncQuestions.module.css";
import { BossSessionLinksContext } from "../contexts/BossSessionLinksContext";
import { annotateBossSessionLinksHtml } from "../lib/bossSessionLinks";
import { IssueMentionLinksContext } from "./IssueMentionText";
import {
  MentionLinkedText,
  useBossSessionLinkEvents,
} from "./MentionLinkedText";
import { MarkdownPreview } from "./MarkdownPreview";
import { QuestionAnswerPanel } from "./QuestionAnswerPanel";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";
import { Textarea } from "./ui/Field";
import { renderFixedFontRichContent } from "./ui/fixedFontRichContent";
import { WorkerQuestionLink } from "./WorkerQuestionLink";

/** Whose question a card is or is about, and where the answer goes. */
function WorkerHeading({
  question,
  message,
  worker,
  answered,
}: {
  question: AsyncQuestion;
  message: string;
  worker: WorkerCard | null;
  answered: boolean;
}) {
  const { t } = useI18n();
  const named = useNamedQuestion(question, message);
  const about = worker ?? named;
  if (!about) return null;
  const { link, target } = about;
  return (
    <div className={styles.worker}>
      <WorkerQuestionLink
        link={link}
        target={target}
        shown={worker?.title ?? question.title}
        labelled
      />
      {!answered && (
        <span>
          {t(
            !worker
              ? "workerQuestionAnswersBoss"
              : worker.unavailable
                ? "workerQuestionUnavailable"
                : "workerAnswersDirectly",
            { session: shortSessionId(link.sessionId) },
          )}
        </span>
      )}
    </div>
  );
}

function AnsweredLine({
  record,
  worker,
}: {
  record: AsyncQuestionRecord;
  worker: WorkerCard | null;
}) {
  const { t } = useI18n();
  const answer = record.answer ?? "";
  if (record.quoted)
    return <p className={styles.sent}>{t("asyncQuestionReplyQuoted")}</p>;
  if (!worker)
    return (
      <p className={styles.sent}>{t("asyncQuestionReplySent", { answer })}</p>
    );
  const session = shortSessionId(worker.link.sessionId);
  return (
    <p className={styles.sent}>
      {!record.elsewhere
        ? t("workerReplySent", { session, answer })
        : answer
          ? t("workerAnsweredWith", { session, answer })
          : t("workerAnswered", { session })}
    </p>
  );
}

function InlineQuestion({
  question,
  message,
  projectPathLinks,
}: {
  question: AsyncQuestion;
  /** All of the text that asks it. */
  message: string;
  projectPathLinks?: readonly ProjectPathLinkTarget[];
}) {
  const state = useAsyncQuestions()!;
  const worker = useWorkerCard(question);
  const { title, options } = worker ?? question;
  const { t } = useI18n();
  const sessionMetadata = useOptionalSessionMetadata();
  const { projectPaths } = useProjectPathLinkSettings();
  const publicShare = usePublicShareContext();
  const basePath = useRemoteBasePath();
  const issueLinks = useContext(IssueMentionLinksContext);
  const bossLinks = useContext(BossSessionLinksContext)?.links ?? null;
  const sessionLinkEvents = useBossSessionLinkEvents();
  const root = useRef<HTMLDivElement>(null);
  const [error, setError] = useState(false);
  const record = state.records[question.id];
  const active = state.activeId === question.id;
  const busy = state.submittingId === question.id;
  const answered = isQuestionAnswered(record);
  const update = state.update;
  const titleHtml = useMemo(
    () =>
      annotateBossSessionLinksHtml(
        annotateIssueMentionsHtml(
          renderFixedFontRichContent(title, {
            diffAware: false,
            linkifyUrls: true,
            projectId:
              sessionMetadata?.files.projectId ??
              publicShare?.projectId ??
              undefined,
            projectPath: sessionMetadata?.files.projectPath ?? undefined,
            basePath,
            publicShare,
            projectPathLinks:
              projectPaths || publicShare ? projectPathLinks : undefined,
          }).html,
          issueLinks,
        ),
        bossLinks,
      ),
    [
      title,
      sessionMetadata?.files.projectId,
      sessionMetadata?.files.projectPath,
      basePath,
      publicShare,
      projectPathLinks,
      projectPaths,
      issueLinks,
      bossLinks,
    ],
  );
  useEffect(() => {
    if (record?.seen || !root.current) return;
    let visible = false;
    const markSeen = () => {
      if (visible && !document.hidden) update(question.id, { seen: true });
    };
    const observer = new IntersectionObserver(
      ([entry]) => {
        visible = (entry?.intersectionRatio ?? 0) >= 0.6;
        markSeen();
      },
      { threshold: 0.6 },
    );
    observer.observe(root.current);
    document.addEventListener("visibilitychange", markSeen);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", markSeen);
    };
  }, [question.id, record?.seen, update]);
  const send = async (answer: string) => {
    setError(false);
    try {
      if (!(await state.submit(question, answer, worker?.deliver)))
        setError(true);
    } catch {
      setError(true);
    }
  };
  const form = worker?.form;
  const settleForm = async (settled: Promise<void>) => {
    setError(false);
    await settled.catch(() => setError(true));
  };
  // Opening a dismissed question from the menu still shows its responder.
  const hidden = record?.dismissed === true && !active && !answered;
  const secondaryActions = (
    <>
      <Button
        variant="ghost"
        size="small"
        disabled={busy}
        onClick={() => (worker ? worker.quote() : state.quote(question))}
      >
        {t("asyncQuestionQuoteMain")}
      </Button>
      <Button
        variant="ghost"
        size="small"
        disabled={busy}
        onClick={() => {
          update(question.id, { dismissed: true });
          if (active) state.returnToPrevious();
        }}
      >
        {t("asyncQuestionDismissShort")}
      </Button>
    </>
  );
  return (
    <div
      className={`${styles.inlineQuestion} ${active ? styles.activeQuestion : ""} ${hidden ? styles.dismissedQuestion : ""}`}
      data-async-question-reply={question.id}
      {...sessionLinkEvents}
    >
      <WorkerHeading
        question={question}
        message={message}
        worker={worker}
        answered={answered}
      />
      <div ref={root}>
        <MarkdownPreview className={styles.questionTitle} html={titleHtml} />
      </div>
      {!form && options.length > 0 && !hidden && (
        <>
          <p className={styles.hint}>{t("asyncQuestionClickToSend")}</p>
          <ul className={styles.options}>
            {options.map((option, index) => (
              <li key={`${index}:${option}`}>
                <LinkableSelectableCard
                  className={styles.option}
                  aria-label={option}
                  disabled={busy || answered}
                  onClick={() => void send(option)}
                >
                  <span aria-hidden="true">•</span>
                  <span>
                    <MentionLinkedText text={option} />
                  </span>
                </LinkableSelectableCard>
              </li>
            ))}
          </ul>
        </>
      )}
      {answered ? (
        <AnsweredLine record={record!} worker={worker} />
      ) : hidden ? (
        <div className={styles.cardActions}>
          <span className={styles.hint}>{t("asyncQuestionDismissed")}</span>
          <Button
            variant="ghost"
            size="small"
            onClick={() => update(question.id, { dismissed: false })}
          >
            {t("asyncQuestionRestoreShort")}
          </Button>
        </div>
      ) : form ? (
        <QuestionAnswerPanel
          request={form}
          sessionId={form.sessionId}
          onSubmit={(answers) => settleForm(worker!.deliverForm(form, answers))}
          onDeny={() => settleForm(worker!.skipForm(form))}
        />
      ) : worker?.unavailable ? null : active ? (
        <form
          className={styles.replyForm}
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || !record?.draft.trim()) return;
            void send(record?.draft ?? "");
          }}
        >
          <Textarea
            rows={3}
            value={record?.draft ?? ""}
            aria-label={t("asyncQuestionReplyTo", {
              question: title,
            })}
            placeholder={t("asyncQuestionReplyPlaceholder")}
            readOnly={busy}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.keyCode === 229)
                return;
              if (event.key === "Escape" && !busy) {
                // The draft stays in the record; only the responder closes.
                event.preventDefault();
                event.stopPropagation();
                state.returnToPrevious();
                return;
              }
              if (event.key !== "Enter" || event.shiftKey) return;
              event.preventDefault();
              if (!event.repeat) event.currentTarget.form?.requestSubmit();
            }}
            onChange={(event) =>
              update(question.id, { draft: event.target.value })
            }
          />
          <div className={styles.replyActions}>
            <Button
              variant="ghost"
              size="small"
              disabled={busy}
              onClick={state.returnToPrevious}
            >
              {t("asyncQuestionCancel")}
            </Button>
            {secondaryActions}
            <Button
              type="submit"
              variant="primary"
              disabled={busy || !record?.draft.trim()}
            >
              {t(busy ? "asyncQuestionSending" : "asyncQuestionSend")}
            </Button>
          </div>
        </form>
      ) : (
        <div className={styles.cardActions}>
          <Button
            variant="ghost"
            size="small"
            onClick={() => state.open(question)}
          >
            {t("asyncQuestionReply")}
          </Button>
          {secondaryActions}
        </div>
      )}
      {error && (
        <Banner tone="error" compact className={styles.sendFailure}>
          {t("asyncQuestionSendFailed")}
        </Banner>
      )}
    </div>
  );
}

export function AsyncQuestionMessage({
  renderId,
  text,
  askProseHtml,
  projectPathLinks,
  fallback,
}: {
  renderId: string;
  text: string;
  askProseHtml?: string;
  projectPathLinks?: readonly ProjectPathLinkTarget[];
  fallback: (text: string, html?: string) => ReactNode;
}) {
  const state = useAsyncQuestions();
  const questions =
    state?.questions.filter((question) => question.renderId === renderId) ?? [];
  const embedded = questions.some((question) => question.embedded);
  const prose = useMemo(() => {
    if (!embedded) return;
    const body = proseWithoutYaAsks(text);
    if (!body) return;
    return {
      body,
      html:
        askProseHtml ??
        renderFixedFontRichContent(body, {
          diffAware: false,
          linkifyUrls: true,
        }).html,
    };
  }, [embedded, text, askProseHtml]);
  if (!questions.length) return fallback(text);
  return (
    <>
      {/* A message made only of its questions needs no copy above them. */}
      {prose && fallback(prose.body, prose.html)}
      {questions.map((question) => (
        <InlineQuestion
          key={question.id}
          question={question}
          message={text}
          projectPathLinks={projectPathLinks}
        />
      ))}
    </>
  );
}
