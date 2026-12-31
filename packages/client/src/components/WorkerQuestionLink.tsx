import type { YaAskTarget } from "@yep-anywhere/shared/transcript/yaAskBlocks";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Link } from "react-router-dom";
import { useHoverCardSettings } from "../hooks/useHoverCardAppearance";
import {
  type SessionHoverCardAnchor,
  useSessionHoverCardController,
} from "../hooks/useSessionHoverCardController";
import {
  useDirectAnswers,
  useWorkerQuestion,
} from "../hooks/useWorkerQuestion";
import { useI18n } from "../i18n";
import type { BossSessionLink } from "../lib/bossSessionLinks";
import { useSessionCollectionRecord } from "../lib/clientSummaryStore";
import {
  questionPath,
  questionTarget,
  shortSessionId,
  type WorkerQuestion,
} from "../lib/workerQuestions";
import { MarkdownPreview } from "./MarkdownPreview";
import { QuestionIcon } from "./QuestionIcon";
import styles from "./WorkerQuestionLink.module.css";

const MARGIN_PX = 8;
const MAX_HEIGHT_PX = 420;

/**
 * An icon for one question of a session under this boss. Pointing at it shows
 * what that session said before it asked; following it opens the session there.
 */
export function WorkerQuestionLink({
  link,
  target,
  shown,
  labelled = false,
}: {
  link: BossSessionLink;
  target: YaAskTarget;
  /** The question as it already reads beside the icon. */
  shown?: string;
  /** Says which session it is, where nothing else does. */
  labelled?: boolean;
}) {
  const { t } = useI18n();
  const supported = useDirectAnswers();
  const record = useSessionCollectionRecord(link.sessionId);
  const { showDelayMs, warmShowDelayMs } = useHoverCardSettings();
  const targetRef = useRef<HTMLAnchorElement>(null);
  const { anchor, hoverCardId, clear, ...handlers } =
    useSessionHoverCardController({
      targetRef,
      showDelayMs,
      warmShowDelayMs,
      enabled: supported,
    });
  const title = link.title || shortSessionId(link.sessionId);
  return (
    <>
      <Link
        ref={targetRef}
        to={questionPath(link.path, target)}
        state={
          target.ask && { asyncQuestion: questionTarget(target.ask, record) }
        }
        className={styles.link}
        aria-label={t("workerQuestionOpen", { session: title })}
        // The card says it where there is one.
        title={
          supported ? undefined : t("workerQuestionOpen", { session: title })
        }
        onClick={clear}
        {...handlers}
      >
        <QuestionIcon size={16} />
        {labelled && <span>{shortSessionId(link.sessionId)}</span>}
      </Link>
      {anchor && (
        <QuestionContextCard
          hoverCardId={hoverCardId}
          anchor={anchor}
          link={link}
          target={target}
          shown={shown}
          onClose={clear}
        />
      )}
    </>
  );
}

const sameWords = (a: string, b: string) =>
  a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

function QuestionContextCard({
  hoverCardId,
  anchor,
  link,
  target,
  shown,
  onClose,
}: {
  hoverCardId: string;
  anchor: SessionHoverCardAnchor;
  link: BossSessionLink;
  target: YaAskTarget;
  shown?: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  const { question, failed } = useWorkerQuestion(link.sessionId, target, {
    enabled: true,
  });
  const [placement, setPlacement] = useState<{
    left: number;
    maxHeight: number;
    top?: number;
    bottom?: number;
  } | null>(null);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the card's size follows what was read.
  useLayoutEffect(() => {
    const card = ref.current;
    if (!card) return;
    const below = window.innerHeight - anchor.rowBottom - MARGIN_PX;
    const above = anchor.rowTop - MARGIN_PX;
    const wanted = Math.min(card.scrollHeight, MAX_HEIGHT_PX);
    const under = wanted <= below || below >= above;
    setPlacement({
      left: Math.max(
        MARGIN_PX,
        Math.min(
          anchor.rowLeft - MARGIN_PX,
          window.innerWidth - card.offsetWidth - MARGIN_PX,
        ),
      ),
      maxHeight: Math.min(under ? below : above, MAX_HEIGHT_PX),
      ...(under
        ? { top: anchor.rowBottom - 1 }
        : { bottom: window.innerHeight - anchor.rowTop - 1 }),
    });
  }, [anchor, question, failed]);

  useEffect(() => {
    const dismiss = (event: Event) => {
      // Scrolling inside the card is reading it.
      if (event.target instanceof Node && ref.current?.contains(event.target))
        return;
      onClose();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("scroll", dismiss, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("scroll", dismiss, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [onClose]);

  return createPortal(
    // It touches the icon, so that the pointer never leaves both on its way.
    <div
      ref={ref}
      data-session-hovercard-id={hoverCardId}
      className={styles.reach}
      onPointerLeave={onClose}
      style={placement ?? { top: 0, left: 0, visibility: "hidden" }}
      role="tooltip"
    >
      <div className={styles.card} data-question-context>
        <div className={styles.session}>
          {link.title || shortSessionId(link.sessionId)}
        </div>
        {question ? (
          <QuestionContext question={question} shown={shown} />
        ) : (
          <p className={styles.note}>
            {t(failed ? "workerQuestionUnavailable" : "workerQuestionLoading")}
          </p>
        )}
      </div>
    </div>,
    document.body,
  );
}

function QuestionContext({
  question: { html, earlier, parts, settled },
  shown,
}: {
  question: WorkerQuestion;
  shown?: string;
}) {
  const { t } = useI18n();
  if (settled)
    return <p className={styles.note}>{t("workerQuestionSettled")}</p>;
  const reworded = parts.filter(
    ({ title }) => shown === undefined || !sameWords(title, shown),
  );
  return (
    <>
      {html ? (
        <MarkdownPreview className={styles.prose} html={html} />
      ) : (
        <p className={earlier ? styles.earlier : styles.note}>
          {earlier ?? t("workerQuestionNoContext")}
        </p>
      )}
      {reworded.length > 0 && (
        <div className={styles.asked}>
          {reworded.map(({ title, options }, index) => (
            <div key={index}>
              <p className={styles.question}>{title}</p>
              {options.length > 0 && (
                <ul className={styles.options}>
                  {options.map((option) => (
                    <li key={option}>{option}</li>
                  ))}
                </ul>
              )}
            </div>
          ))}
        </div>
      )}
    </>
  );
}
