import styles from "./UserPromptBlock.module.css";
import textStyles from "./TextBlock.module.css";
import listStyles from "../MessageList.module.css";
import {
  Children,
  memo,
  useContext,
  type ReactNode,
  type RefObject,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ProjectPathLinkTarget } from "@yep-anywhere/shared";
import type { PromptSender } from "@yep-anywhere/shared/transcript/turnSender";
import { useI18n } from "../../i18n";
import { useQuoteableTextSource } from "../../hooks/useQuoteableTextSource";
import { formatCommandDuration } from "@yep-anywhere/shared/transcript/shellToolOutput";
import type { SteerTiming } from "../../lib/steerPlacement";
import type { UserPromptDeliveryState } from "../../lib/deliveryState";
import {
  type UploadedFileInfo,
  getFilename,
  bossCompletion,
  splitBossSessions,
} from "../../lib/parseUserPrompt";
import { parseTranscriptUserPrompt } from "../../lib/transcriptUserPrompt";
import type { ContentBlock } from "../../types";
import { AttachmentChip } from "../AttachmentChip";
import { Button, ButtonBase, IconButton } from "../ui/Button";
import { CopyTextButton } from "../ui/CopyTextButton";
import { Popover } from "../ui/Popover";
import { ForkTurnMenu } from "./ForkTurnMenu";
import { useUserPromptActionPacking } from "./useUserPromptActionPacking";
import { UserPromptLinkedText } from "./UserPromptLinkedText";
import { WorkerQuestionLink } from "../WorkerQuestionLink";
import { BossSessionLinksContext } from "../../contexts/BossSessionLinksContext";
import {
  type AskPointer,
  parseAskPointer,
} from "@yep-anywhere/shared/transcript/askPointers";
import { NamedSessionLink, UserPromptSenderLink } from "./UserPromptSenderLink";

const MAX_LINES = 12;
const MAX_CHARS = MAX_LINES * 100;

interface Props {
  content: string | ContentBlock[];
  /** Render id of this turn, for the turn index and same-session Clear entries. */
  messageId?: string;
  projectPathLinks?: readonly ProjectPathLinkTarget[];
  onCorrect?: () => void;
  onCancelUnconfirmed?: () => void;
  onTrimBefore?: () => void;
  /** Fork the session from just before this turn (real prefix fork only). */
  onForkBefore?: () => void;
  /** Fork the session through this completed turn. */
  onForkAfter?: () => void;
  /** Enter the explicit fork-after-with-summary workflow. */
  onForkAfterSummary?: () => void;
  /** The selected turn is still active and cannot be retained yet. */
  forkAfterDisabled?: boolean;
  extraActions?: ReactNode;
  /**
   * "sent" while the turn exists only as the optimistic echo (not yet proven
   * in the durable transcript); rendered fainter with a small "sent" tag in
   * the bubble's right margin. Absent or "confirmed" renders the normal
   * bubble. See lib/deliveryState.ts.
   */
  deliveryState?: UserPromptDeliveryState;
  /** Set when the bubble is shown where the agent received it. */
  steerTiming?: SteerTiming;
  /** Session that sent this turn, linked beneath the bubble. */
  deliveredBy?: PromptSender;
}

interface CorrectionDisplay {
  correctedText: string;
  change?: string;
}

const CORRECTION_PREFIX = "Correction to previous message:\n";
const CORRECTION_CHANGE_SEPARATOR = "\n\nChange: ";

function parseCorrectionDisplay(text: string): CorrectionDisplay | null {
  if (!text.startsWith(CORRECTION_PREFIX)) {
    return null;
  }

  const body = text.slice(CORRECTION_PREFIX.length);
  const changeIndex = body.indexOf(CORRECTION_CHANGE_SEPARATOR);
  const correctedText = changeIndex === -1 ? body : body.slice(0, changeIndex);
  const change =
    changeIndex === -1
      ? undefined
      : body.slice(changeIndex + CORRECTION_CHANGE_SEPARATOR.length).trim();

  if (!correctedText.trim()) {
    return null;
  }

  return {
    correctedText,
    ...(change ? { change } : {}),
  };
}

function getUserPromptCopyText(text: string): string {
  const correction = parseCorrectionDisplay(text);
  if (!correction) {
    return text;
  }

  return correction.change
    ? `${correction.correctedText}\n\nChange: ${correction.change}`
    : correction.correctedText;
}

/**
 * Renders file metadata (opened files) below the user prompt
 */
function OpenedFilesMetadata({ files }: { files: string[] }) {
  if (files.length === 0) return null;

  return (
    <div className={styles.userPromptMetadata} data-user-prompt-metadata>
      {files.map((filePath) => (
        <span
          key={filePath}
          className={styles.openedFile}
          data-opened-file
          title={`file was opened in editor: ${filePath}`}
        >
          {getFilename(filePath)}
        </span>
      ))}
    </div>
  );
}

/** An icon for each question a line of the note tells of. */
function NotedQuestions({
  sessionId,
  pointers,
}: {
  sessionId: string;
  pointers: readonly AskPointer[];
}) {
  const link = useContext(BossSessionLinksContext)?.links.byId(sessionId);
  if (!link || !pointers.length) return null;
  return pointers.map((pointer) => {
    const place = parseAskPointer(pointer);
    return (
      place && (
        <span key={pointer}>
          {" "}
          <WorkerQuestionLink link={link} target={{ sessionId, ...place }} />
        </span>
      )
    );
  });
}

/**
 * What Yep Anywhere told a boss session with this turn. It starts open, so a
 * reply such as "No action needed" has its cause above it; the instructions
 * and file paths meant for the boss wait behind the row's `…`.
 */
function BossNote({ note }: { note?: string }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(true);
  const [showDetails, setShowDetails] = useState(false);
  if (!note) return null;
  const completion = open ? undefined : bossCompletion(note);
  const { trailing, sessions } = splitBossSessions(note);
  // One line is news, such as "- and 3 more"; more is standing instructions.
  const trailingIsDetail = trailing.trim().includes("\n");
  const instructions = [
    ...sessions.map(({ preamble }) => preamble),
    trailingIsDetail ? trailing : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const hasDetails =
    Boolean(instructions) ||
    sessions.some(({ lines }) => lines.some(({ path }) => path));
  return (
    <div className={styles.bossNote} data-boss-note>
      <div className={styles.bossNoteRow}>
        <ButtonBase
          className={styles.bossNoteToggle}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <span className={styles.bossNoteArrow} aria-hidden="true">
            ▶
          </span>
          <span>
            {t(
              !completion
                ? "projectBossNote"
                : completion.step
                  ? "projectBossStepComplete"
                  : "projectBossTaskComplete",
            )}
          </span>
        </ButtonBase>
        {completion && (
          <span className={styles.bossCompletion}>
            <NamedSessionLink
              sessionId={completion.sessionId}
              title={completion.title}
            />
          </span>
        )}
        {open && hasDetails && (
          <Button
            variant="secondary"
            size="dense"
            className={styles.bossDetailsToggle}
            aria-expanded={showDetails}
            aria-label={t("projectBossDetails")}
            title={instructions || t("projectBossDetails")}
            onClick={() => setShowDetails(!showDetails)}
          >
            …
          </Button>
        )}
      </div>
      {open && (
        <div className={styles.bossNoteText}>
          {sessions.map((session, index) => {
            const { preamble, sessionId, title, facts, event, lines } = session;
            const asks = (pointers: readonly AskPointer[]) => (
              <NotedQuestions sessionId={sessionId} pointers={pointers} />
            );
            return (
              <div key={index} className={styles.bossSession}>
                {showDetails && preamble && <div>{preamble}</div>}
                <strong>
                  <NamedSessionLink sessionId={sessionId} title={title} />
                </strong>{" "}
                {facts}
                {event && (
                  <div className={styles.bossEvent}>
                    {event}
                    {asks(session.pointers)}
                  </div>
                )}
                {lines.map(({ text, update, path, pointers }, i) =>
                  path && !showDetails ? null : (
                    <div
                      key={i}
                      className={update ? styles.bossEvent : undefined}
                    >
                      {text}
                      {asks(pointers)}
                    </div>
                  ),
                )}
              </div>
            );
          })}
          {(showDetails || !trailingIsDetail) && trailing}
        </div>
      )}
    </div>
  );
}

/**
 * Renders uploaded file attachments below the user prompt
 */
function UploadedFilesMetadata({
  files,
  messageId,
}: {
  files: UploadedFileInfo[];
  messageId?: string;
}) {
  if (files.length === 0) return null;

  return (
    <div className={styles.userPromptMetadata} data-user-prompt-metadata>
      {files.map((file) => (
        <AttachmentChip
          key={file.path}
          transcriptItemId={messageId}
          originalName={file.originalName}
          path={file.path}
          mimeType={file.mimeType}
          sizeLabel={file.size}
          imageWidth={file.width}
          imageHeight={file.height}
          previewUrl={file.previewUrl}
        />
      ))}
    </div>
  );
}

/**
 * Renders text content with optional truncation and "Show more" button
 */
function CollapsibleText({
  messageId,
  projectPathLinks,
  text,
}: {
  messageId?: string;
  projectPathLinks?: readonly ProjectPathLinkTarget[];
  text: string;
}) {
  const [isExpanded, setIsExpanded] = useState(false);
  const lines = text.split("\n");
  const exceedsLines = lines.length > MAX_LINES;
  const exceedsChars = text.length > MAX_CHARS;
  const needsTruncation = exceedsLines || exceedsChars;
  const fullTextRef = useQuoteableTextSource<HTMLDivElement>(
    text,
    undefined,
    "literal",
  );

  // Truncate by lines first, then by characters if still too long
  let truncatedText = exceedsLines
    ? lines.slice(0, MAX_LINES).join("\n")
    : text;
  if (truncatedText.length > MAX_CHARS) {
    truncatedText = truncatedText.slice(0, MAX_CHARS);
  }
  const truncatedRef = useQuoteableTextSource<HTMLDivElement>(
    truncatedText,
    undefined,
    "literal",
  );

  if (!needsTruncation || isExpanded) {
    return (
      <div className={textStyles.textBlock} data-text-block>
        <div ref={fullTextRef}>
          <UserPromptLinkedText
            transcriptItemId={messageId}
            text={text}
            projectPathLinks={projectPathLinks}
          />
        </div>
        {isExpanded && needsTruncation && (
          <Button
            variant="ghost"
            size="small"
            className={textStyles.showMoreBtn}
            data-show-more-btn
            onClick={() => setIsExpanded(false)}
          >
            Show less
          </Button>
        )}
      </div>
    );
  }

  return (
    <div
      className={`${textStyles.textBlock} ${styles.collapsibleText}`}
      data-text-block
      data-collapsible-text
    >
      <div
        ref={truncatedRef}
        className={styles.truncatedContent}
        data-truncated-content
      >
        {/* A char-level cut can land mid-URL; don't link a truncated target. */}
        <UserPromptLinkedText
          transcriptItemId={messageId}
          text={truncatedText}
          projectPathLinks={projectPathLinks}
          suppressTrailingUrl={true}
        />
        <div className={styles.fadeOverlay} data-fade-overlay />
      </div>
      <Button
        variant="ghost"
        size="small"
        className={textStyles.showMoreBtn}
        data-show-more-btn
        data-reveals-text
        onClick={() => setIsExpanded(true)}
      >
        Show more
      </Button>
    </div>
  );
}

function UserPromptActionButtons({
  actionsRef,
  messageId,
  onCorrect,
  onCancelUnconfirmed,
  onTrimBefore,
  onForkBefore,
  onForkAfter,
  onForkAfterSummary,
  forkAfterDisabled,
  copyText,
  extraActions,
}: {
  actionsRef: RefObject<HTMLDivElement | null>;
  messageId?: string;
  onCorrect?: () => void;
  onCancelUnconfirmed?: () => void;
  onTrimBefore?: () => void;
  onForkBefore?: () => void;
  onForkAfter?: () => void;
  onForkAfterSummary?: () => void;
  forkAfterDisabled?: boolean;
  copyText?: string;
  extraActions?: ReactNode;
}) {
  const { t } = useI18n();

  if (
    !onCorrect &&
    !onCancelUnconfirmed &&
    !onTrimBefore &&
    !onForkAfter &&
    !copyText &&
    !extraActions
  )
    return null;

  return (
    <div
      ref={actionsRef}
      className={styles.userPromptActions}
      data-user-prompt-actions
    >
      {copyText && (
        <CopyTextButton
          text={copyText}
          label={t("userPromptCopyAction")}
          className={styles.userPromptAction}
          data-user-prompt-action
        />
      )}
      {onCorrect && (
        <IconButton
          variant="secondary"
          size="small"
          className={styles.userPromptAction}
          data-user-prompt-action
          onClick={onCorrect}
          label={t("userPromptEditAction")}
          title={t("userPromptEditAction")}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 20h9" />
            <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
          </svg>
        </IconButton>
      )}
      {onCancelUnconfirmed && (
        <IconButton
          variant="danger-outline"
          size="small"
          className={styles.userPromptAction}
          data-user-prompt-action
          onClick={onCancelUnconfirmed}
          label={t("userPromptCancelUnconfirmedAction")}
          title={t("userPromptCancelUnconfirmedAction")}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
          </svg>
        </IconButton>
      )}
      {onForkAfter && (
        <ForkTurnMenu
          messageId={messageId}
          onForkBefore={onForkBefore}
          onForkAfter={onForkAfter}
          onForkAfterSummary={onForkAfterSummary}
          afterDisabled={forkAfterDisabled}
        />
      )}
      {onTrimBefore && (
        <IconButton
          variant="secondary"
          size="small"
          className={styles.userPromptAction}
          data-user-prompt-action
          onClick={onTrimBefore}
          label={t("userPromptShowStartingHere")}
          title={t("userPromptShowStartingHere")}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M4 7h16" />
            <path d="M4 12h10" />
            <path d="M4 17h6" />
            <path d="m15 16 3 3 3-3" />
            <path d="M18 5v14" />
          </svg>
        </IconButton>
      )}
      {extraActions}
    </div>
  );
}

/**
 * Small "sent" tag in the bubble's right margin while the turn is
 * server-accepted but not yet proven in the durable transcript; disappears
 * entirely on confirmation so the steady state stays unadorned. Hover shows
 * the short explanation (title); click/tap toggles a popover with the full
 * one, since touch devices never see the title. The tag sits in the right
 * margin, so the popover extends leftward from it.
 */
function DeliveryStateMarker({
  deliveryState,
}: {
  deliveryState?: UserPromptDeliveryState;
}) {
  const { t } = useI18n();
  const [showDetail, setShowDetail] = useState(false);
  const markerRef = useRef<HTMLButtonElement>(null);
  if (deliveryState !== "sent") return null;
  return (
    <>
      <ButtonBase
        ref={markerRef}
        className={styles.userPromptDeliveryMarker}
        data-user-prompt-delivery-marker
        title={t("userPromptDeliverySent")}
        aria-label={t("userPromptDeliverySent")}
        aria-expanded={showDetail}
        onClick={() => setShowDetail((open) => !open)}
        onBlur={() => setShowDetail(false)}
      >
        {t("userPromptDeliverySentLabel")}
      </ButtonBase>
      <Popover
        open={showDetail}
        onClose={() => setShowDetail(false)}
        anchorRef={markerRef}
        placement="bottom-end"
        role="status"
        surface="card"
        style={{ maxWidth: "min(340px, 85dvw)" }}
      >
        {t("userPromptDeliverySentDetail")}
      </Popover>
    </>
  );
}

/** How long a moved steer waited, and what its sender was looking at. */
function SteerTimingMarker({ timing }: { timing?: SteerTiming }) {
  const { t } = useI18n();
  const [showDetail, setShowDetail] = useState(false);
  const markerRef = useRef<HTMLButtonElement>(null);
  if (!timing) return null;
  const sent = new Date(timing.sentAt);
  const received = new Date(timing.receivedAt);
  const delay = formatCommandDuration(
    Math.max(0, Math.round((received.getTime() - sent.getTime()) / 1000)),
  );
  const title = t("userPromptSteerTimingTitle", { delay });
  return (
    <>
      <ButtonBase
        ref={markerRef}
        className={styles.steerTiming}
        data-steer-timing
        title={title}
        aria-label={title}
        aria-expanded={showDetail}
        onClick={() => setShowDetail((open) => !open)}
        onBlur={() => setShowDetail(false)}
      >
        +{delay}
      </ButtonBase>
      <Popover
        open={showDetail}
        onClose={() => setShowDetail(false)}
        anchorRef={markerRef}
        placement="bottom-end"
        role="status"
        surface="card"
        style={{ maxWidth: "min(340px, 85dvw)" }}
      >
        <div>
          {t("userPromptSteerTimingDetail", {
            sent: sent.toLocaleTimeString(),
            received: received.toLocaleTimeString(),
          })}
        </div>
        {timing.hadSeen && (
          <>
            <div>{t("userPromptSteerTimingHadSeen")}</div>
            <blockquote className={styles.steerHadSeen}>
              {timing.hadSeen}
            </blockquote>
          </>
        )}
      </Popover>
    </>
  );
}

function UserPromptText({
  messageId,
  projectPathLinks,
  text,
}: {
  messageId?: string;
  projectPathLinks?: readonly ProjectPathLinkTarget[];
  text: string;
}) {
  const correction = parseCorrectionDisplay(text);
  if (!correction) {
    return (
      <CollapsibleText
        messageId={messageId}
        text={text}
        projectPathLinks={projectPathLinks}
      />
    );
  }

  return (
    <div>
      <div
        className={styles.userPromptCorrectionLabel}
        data-user-prompt-correction-label
      >
        Correction
      </div>
      <CollapsibleText
        text={correction.correctedText}
        projectPathLinks={projectPathLinks}
      />
      {correction.change && (
        <div
          className={styles.userPromptCorrectionChange}
          data-user-prompt-correction-change
        >
          Change:{" "}
          <UserPromptLinkedText
            text={correction.change}
            projectPathLinks={projectPathLinks}
          />
        </div>
      )}
    </div>
  );
}

export const UserPromptBlock = memo(function UserPromptBlock({
  content,
  messageId,
  projectPathLinks,
  onCorrect,
  onCancelUnconfirmed,
  onTrimBefore,
  onForkBefore,
  onForkAfter,
  onForkAfterSummary,
  forkAfterDisabled,
  extraActions,
  deliveryState,
  steerTiming,
  deliveredBy,
}: Props) {
  const senderLink = deliveredBy && (
    <UserPromptSenderLink sender={deliveredBy} />
  );
  const unconfirmedClass =
    deliveryState === "sent" ? styles.userPromptUnconfirmed : "";
  const actionCount =
    Number(Boolean(content)) +
    Number(Boolean(onCorrect)) +
    Number(Boolean(onCancelUnconfirmed)) +
    Number(Boolean(onForkAfter)) +
    Number(Boolean(onTrimBefore)) +
    Children.count(extraActions);
  const measurementKey =
    typeof content === "string"
      ? content
      : content
          .map((block) =>
            block.type === "text" && typeof block.text === "string"
              ? block.text
              : block.type,
          )
          .join("\0");
  const actionPacking = useUserPromptActionPacking(actionCount, measurementKey);
  const { text, openedFiles, uploadedFiles, bossNote } = useMemo(
    () => parseTranscriptUserPrompt(content),
    [content],
  );
  if (typeof content === "string") {
    // Don't render if there's no actual text content
    if (!text) {
      const hasMetadata =
        openedFiles.length > 0 || uploadedFiles.length > 0 || Boolean(bossNote);
      return hasMetadata ? (
        <>
          <UploadedFilesMetadata files={uploadedFiles} messageId={messageId} />
          <OpenedFilesMetadata files={openedFiles} />
          <BossNote note={bossNote} />
          {senderLink}
        </>
      ) : null;
    }

    return (
      <div
        ref={actionPacking.containerRef}
        className={`${styles.userPromptContainer} ${steerTiming ? styles.userPromptSteerTimed : ""}`}
        data-user-prompt-container
        style={actionPacking.style}
      >
        <div
          ref={actionPacking.bubbleRef}
          className={`${listStyles.message} ${styles.messageUserPrompt} ${onCorrect ? styles.userPromptCorrectable : ""} ${unconfirmedClass}`}
          data-message
          data-message-user-prompt
          data-user-prompt-correctable={onCorrect ? true : undefined}
          data-user-prompt-unconfirmed={deliveryState === "sent" || undefined}
        >
          <div className={styles.messageContent} data-message-content>
            <UserPromptText
              messageId={messageId}
              text={text}
              projectPathLinks={projectPathLinks}
            />
            <DeliveryStateMarker deliveryState={deliveryState} />
            <UploadedFilesMetadata
              files={uploadedFiles}
              messageId={messageId}
            />
          </div>
        </div>
        <UserPromptActionButtons
          actionsRef={actionPacking.actionsRef}
          messageId={messageId}
          onCorrect={onCorrect}
          onCancelUnconfirmed={onCancelUnconfirmed}
          onTrimBefore={onTrimBefore}
          onForkBefore={onForkBefore}
          onForkAfter={onForkAfter}
          onForkAfterSummary={onForkAfterSummary}
          forkAfterDisabled={forkAfterDisabled}
          copyText={getUserPromptCopyText(text)}
          extraActions={extraActions}
        />
        <OpenedFilesMetadata files={openedFiles} />
        <BossNote note={bossNote} />
        {senderLink}
        <SteerTimingMarker timing={steerTiming} />
      </div>
    );
  }

  if (!text) {
    const hasMetadata =
      openedFiles.length > 0 || uploadedFiles.length > 0 || Boolean(bossNote);
    return hasMetadata ? (
      <>
        <UploadedFilesMetadata files={uploadedFiles} messageId={messageId} />
        <OpenedFilesMetadata files={openedFiles} />
        <BossNote note={bossNote} />
        {senderLink}
      </>
    ) : (
      <>
        <div
          className={`${listStyles.message} ${styles.messageUserPrompt}`}
          data-message
          data-message-user-prompt
        >
          <div className={styles.messageContent} data-message-content>
            <div className={textStyles.textBlock} data-text-block>
              [Complex content]
            </div>
          </div>
        </div>
        {senderLink}
      </>
    );
  }

  return (
    <div
      ref={actionPacking.containerRef}
      className={`${styles.userPromptContainer} ${steerTiming ? styles.userPromptSteerTimed : ""}`}
      data-user-prompt-container
      style={actionPacking.style}
    >
      <div
        ref={actionPacking.bubbleRef}
        className={`${listStyles.message} ${styles.messageUserPrompt} ${onCorrect ? styles.userPromptCorrectable : ""} ${unconfirmedClass}`}
        data-message
        data-message-user-prompt
        data-user-prompt-correctable={onCorrect ? true : undefined}
        data-user-prompt-unconfirmed={deliveryState === "sent" || undefined}
      >
        <div className={styles.messageContent} data-message-content>
          <UserPromptText
            messageId={messageId}
            text={text}
            projectPathLinks={projectPathLinks}
          />
          <DeliveryStateMarker deliveryState={deliveryState} />
          <UploadedFilesMetadata files={uploadedFiles} messageId={messageId} />
        </div>
      </div>
      <UserPromptActionButtons
        actionsRef={actionPacking.actionsRef}
        messageId={messageId}
        onCorrect={onCorrect}
        onCancelUnconfirmed={onCancelUnconfirmed}
        onTrimBefore={onTrimBefore}
        onForkBefore={onForkBefore}
        onForkAfter={onForkAfter}
        onForkAfterSummary={onForkAfterSummary}
        forkAfterDisabled={forkAfterDisabled}
        copyText={getUserPromptCopyText(text)}
        extraActions={extraActions}
      />
      <OpenedFilesMetadata files={openedFiles} />
      <BossNote note={bossNote} />
      {senderLink}
      <SteerTimingMarker timing={steerTiming} />
    </div>
  );
});
