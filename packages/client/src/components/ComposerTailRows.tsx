import type {
  ProjectQueueItemStatus,
  SessionQueuedMessageSummary,
  UploadedFile,
} from "@yep-anywhere/shared";
import type { ReactNode } from "react";
import { type TranslationFn, useI18n } from "../i18n";
import type { ComposerEditAvailabilityStore } from "../lib/composerDraftSignal";
import { formatFileSize } from "../lib/formatFileSize";
import type { ComposerTailDisplayRow } from "../lib/sessionDetail/composerTail";
import { AttachmentChip } from "./AttachmentChip";
import promptStyles from "./blocks/UserPromptBlock.module.css";
import { MessageAge } from "./MessageAge";
import messageInputStyles from "./MessageInput.module.css";
import styles from "./MessageList.module.css";
import {
  QueuedEffortBadge,
  type QueuedEffortContext,
} from "./QueuedEffortBadge";
import { PlayIcon, QueuedMessageActions, XIcon } from "./QueuedMessageActions";
import {
  ClearloopCountdown,
  getDeferredMessageStatus,
} from "./QueuedMessageStatus";
import itemStyles from "./RenderItemComponent.module.css";
import { Badge } from "./ui/Badge";
import { Banner } from "./ui/Banner";
import { Button } from "./ui/Button";
import { CopyTextButton } from "./ui/CopyTextButton";
import { LinkifiedText } from "./ui/LinkifiedText";

/** Pending message waiting for server confirmation */
export interface PendingMessage {
  tempId: string;
  content: string;
  timestamp: string;
  clientOrder?: number;
  status?: string;
  attachments?: UploadedFile[];
}

/** Deferred message queued server-side */
export type DeferredMessage = SessionQueuedMessageSummary;

export interface InlineProjectQueueMessage {
  id: string;
  content: string;
  timestamp: string;
  status: ProjectQueueItemStatus;
  projectPosition: number;
  attachmentCount?: number;
  attachments?: UploadedFile[];
  lastError?: string;
  isMutating?: boolean;
  canEdit?: boolean;
}

type ComposerTailRow = ComposerTailDisplayRow<
  PendingMessage,
  DeferredMessage,
  InlineProjectQueueMessage
>;
type PendingTailRow = Extract<ComposerTailRow, { kind: "pending" }>;
type DeferredTailRow = Extract<ComposerTailRow, { kind: "deferred" }>;
type ProjectQueueTailRow = Extract<ComposerTailRow, { kind: "project-queue" }>;

interface ComposerTailRowsProps {
  composerTailRows: ComposerTailRow[];
  nowMs: number;
  queuedEffortContext?: QueuedEffortContext;
  composerEditAvailabilityStore?: ComposerEditAvailabilityStore;
  projectQueueDispatchPaused: boolean;
  projectQueueDispatchMutating: boolean;
  onCancelDeferred?: (tempId: string) => void;
  onCancelClearloop?: () => void;
  onEditDeferred?: (tempId: string) => void;
  onSteerDeferred?: (tempId: string) => void;
  steersRegularQueued?: boolean;
  onDeliverDeferredWithoutCompaction?: (tempId: string) => void;
  onResumeRecoveredDeferred?: (queueId: string) => void;
  onSteerRecoveredDeferred?: (queueId: string) => void;
  onDeleteRecoveredDeferred?: (queueId: string) => void;
  onCancelProjectQueueMessage?: (itemId: string) => void;
  onEditProjectQueueMessage?: (itemId: string) => void;
  onSteerProjectQueueMessage?: (itemId: string) => void;
  onResumeProjectQueueDispatch?: () => void;
}

type ComposerTailRowContext = Omit<
  ComposerTailRowsProps,
  "composerTailRows"
> & {
  /** Per live queued row, how many a steer of it takes along; see below. */
  steerThroughCounts?: ReadonlyMap<string, number>;
};

/**
 * The element every tail row renders as. A pending message keeps its key when
 * it becomes a queued one, so both must stay this same element type for the
 * row to keep its DOM.
 */
function ComposerTailRowFrame({
  tailRow,
  nowMs,
  children,
}: {
  tailRow: ComposerTailRow;
  nowMs: number;
  children: ReactNode;
}) {
  const { hasMessageAge, showAgeByDefault, timestampMs } = tailRow;
  const isPending = tailRow.kind === "pending";
  return (
    <div
      className={`${isPending ? promptStyles.pendingMessage : styles.deferredMessage} ${itemStyles.messageRenderRow} ${hasMessageAge ? `${itemStyles["has-message-age"]}` : ""} ${showAgeByDefault ? `${itemStyles["is-message-age-visible"]}` : ""}`}
      data-pending-message={isPending || undefined}
      data-deferred-message={!isPending || undefined}
      data-message-render-row
      data-has-message-age={hasMessageAge || undefined}
      data-is-message-age-visible={showAgeByDefault || undefined}
    >
      <div
        className={itemStyles.messageRenderContent}
        data-message-render-content
      >
        {children}
      </div>
      <MessageAge timestampMs={timestampMs} nowMs={nowMs} />
    </div>
  );
}

function ComposerTailAttachments({
  attachments,
}: {
  attachments: readonly UploadedFile[] | undefined;
}) {
  if (!attachments?.length) return null;
  return (
    <div className={messageInputStyles.attachmentList} data-attachment-list>
      {attachments.map((file) => (
        <AttachmentChip
          key={file.id}
          attachmentId={file.id}
          originalName={file.originalName}
          path={file.path}
          mimeType={file.mimeType}
          sizeLabel={formatFileSize(file.size)}
          imageWidth={file.width}
          imageHeight={file.height}
        />
      ))}
    </div>
  );
}

function QueuedAttachmentCount({ count }: { count: number | undefined }) {
  const label = `${count} attachment${count === 1 ? "" : "s"} queued`;
  return (
    <span
      className={styles.deferredMessageAttachments}
      title={label}
      role="img"
      aria-label={label}
    >
      <svg
        width="12"
        height="12"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
      </svg>
      <span>{count}</span>
    </span>
  );
}

// The rows are rendered by plain functions rather than components: a component
// per kind would give a pending message a new element type once it is queued.
function renderPendingRow(tailRow: PendingTailRow, nowMs: number) {
  const pending = tailRow.message;
  return (
    <ComposerTailRowFrame key={tailRow.key} tailRow={tailRow} nowMs={nowMs}>
      <div
        className={`${promptStyles.messageUserPrompt} ${promptStyles.pendingMessageBubble}`}
        data-message-user-prompt
        data-pending-message-bubble
      >
        <LinkifiedText text={pending.content} />
      </div>
      <ComposerTailAttachments attachments={pending.attachments} />
      <div
        className={promptStyles.pendingMessageFooter}
        data-pending-message-footer
      >
        <div
          className={promptStyles.pendingMessageStatus}
          data-pending-message-status
        >
          {pending.status || "Sending..."}
        </div>
        <div className={styles.deferredMessageActions}>
          <CopyTextButton
            text={pending.content}
            label="Copy message text"
            variant="ghost"
            size="small"
            showTextLabel
            onClick={(event) => event.stopPropagation()}
          />
        </div>
      </div>
    </ComposerTailRowFrame>
  );
}

function projectQueueStatusLabel(
  tailRow: ProjectQueueTailRow,
  t: TranslationFn,
): string {
  const position = { position: tailRow.message.projectPosition };
  switch (tailRow.projectQueueStatusKind) {
    case "dispatching":
      return t("projectQueueInlineStatusDispatching", position);
    case "failed":
      return t("projectQueueInlineStatusFailed", position);
    case "queued":
      return t("projectQueueInlineStatusQueued", position);
  }
}

function ProjectQueueRowActions({
  tailRow,
  context: {
    composerEditAvailabilityStore,
    projectQueueDispatchPaused,
    projectQueueDispatchMutating,
    onCancelProjectQueueMessage,
    onEditProjectQueueMessage,
    onSteerProjectQueueMessage,
    onResumeProjectQueueDispatch,
  },
}: {
  tailRow: ProjectQueueTailRow;
  context: ComposerTailRowContext;
}) {
  const { t } = useI18n();
  const projectQueue = tailRow.message;
  return (
    <QueuedMessageActions
      variant="project"
      text={projectQueue.content}
      composerEditAvailabilityStore={composerEditAvailabilityStore}
      itemCanEdit={projectQueue.canEdit !== false}
      disabled={projectQueue.isMutating || projectQueueDispatchMutating}
      onResume={
        projectQueueDispatchPaused ? onResumeProjectQueueDispatch : undefined
      }
      onEdit={
        tailRow.allowsCancel && onEditProjectQueueMessage
          ? () => onEditProjectQueueMessage(projectQueue.id)
          : undefined
      }
      onSteer={
        tailRow.projectQueueStatusKind === "queued" &&
        onSteerProjectQueueMessage
          ? () => onSteerProjectQueueMessage(projectQueue.id)
          : undefined
      }
      steerLabel={t("projectQueueInlineSteer")}
      onCancel={
        tailRow.allowsCancel && onCancelProjectQueueMessage
          ? () => onCancelProjectQueueMessage(projectQueue.id)
          : undefined
      }
    />
  );
}

function renderProjectQueueRow(
  tailRow: ProjectQueueTailRow,
  context: ComposerTailRowContext,
  t: TranslationFn,
) {
  const projectQueue = tailRow.message;
  return (
    <ComposerTailRowFrame
      key={tailRow.key}
      tailRow={tailRow}
      nowMs={context.nowMs}
    >
      <div
        className={`${promptStyles.messageUserPrompt} ${styles.queuedBubble} ${styles.projectQueueBubble}`}
        data-message-user-prompt
      >
        <LinkifiedText text={projectQueue.content} />
      </div>
      <ComposerTailAttachments attachments={projectQueue.attachments} />
      <div className={styles.deferredMessageFooter}>
        <span
          className={`${styles.deferredMessageStatus} ${styles.projectQueueInlineMessageStatus}`}
        >
          {projectQueueStatusLabel(tailRow, t)}
        </span>
        {tailRow.showAttachmentCountBadge ? (
          <QueuedAttachmentCount count={projectQueue.attachmentCount} />
        ) : null}
        {projectQueue.lastError && (
          <Banner tone="error" compact>
            {projectQueue.lastError}
          </Banner>
        )}
        <ProjectQueueRowActions tailRow={tailRow} context={context} />
      </div>
    </ComposerTailRowFrame>
  );
}

function deferredRowStatus(
  tailRow: DeferredTailRow,
  nowMs: number,
  t: TranslationFn,
): ReactNode {
  const deferred = tailRow.message;
  if (tailRow.isRecovered) return t("sessionRecoveredQueuedPaused");
  if (deferred.yaCommand === "clearloop") {
    return (
      deferred.clearloop && <ClearloopCountdown progress={deferred.clearloop} />
    );
  }
  if (tailRow.isYaCommand) return t("sessionQueuedYaCommandAfterTurn");
  switch (deferred.compactionGate?.state) {
    case "compacting":
      return t(
        deferred.operation === "compact"
          ? "queuedCompactRunning"
          : "sessionQueuedCompactingFirst",
      );
    case "unconfirmed":
      return t("queuedCompactUnconfirmed");
    case "failed":
      return t("sessionQueuedCompactionFailed");
    default:
      return getDeferredMessageStatus({
        isPatient: tailRow.isPatient,
        lanePosition: tailRow.lanePosition,
        timestampMs: tailRow.timestampMs,
        nowMs,
      });
  }
}

function deferredRowStatusTitle(
  tailRow: DeferredTailRow,
  t: TranslationFn,
): string | undefined {
  if (tailRow.isRecovered) return t("sessionRecoveredQueuedPausedTitle");
  const gateReason = tailRow.message.compactionGate?.reason;
  if (gateReason) return gateReason;
  return tailRow.isPatient
    ? "Patient queue waits for verified quiet. Regular queued messages may pass it."
    : undefined;
}

function steerQueuedMessageLabel(
  tailRow: DeferredTailRow,
  t: TranslationFn,
): string {
  const earlierPatientCount = tailRow.lanePosition?.patientIndex ?? 0;
  return earlierPatientCount > 0
    ? t("sessionSteerQueuedMessageThrough", {
        count: String(earlierPatientCount),
        suffix: earlierPatientCount === 1 ? "" : "s",
      })
    : t("sessionSteerQueuedMessageNow");
}

/**
 * How many earlier live queued messages a steer of each takes along. A message
 * behind one that cannot be steered is left out: the server refuses it.
 */
function queuedSteerThroughCounts(
  rows: readonly ComposerTailRow[],
): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (row.kind !== "deferred" || row.isRecovered || row.isYaCommand) continue;
    if (!canSteerDeferred(row.message)) break;
    counts.set(row.key, counts.size);
  }
  return counts;
}

function queuedSteerAction(
  tailRow: DeferredTailRow,
  { onSteerDeferred, steerThroughCounts }: ComposerTailRowContext,
  t: TranslationFn,
): { onSteer?: () => void; steerLabel?: string } {
  const { tempId } = tailRow.message;
  if (!tempId || !onSteerDeferred) return {};
  const onSteer = () => onSteerDeferred(tempId);
  if (!steerThroughCounts)
    return tailRow.isPatient && canSteerDeferred(tailRow.message)
      ? { onSteer, steerLabel: steerQueuedMessageLabel(tailRow, t) }
      : {};
  const count = steerThroughCounts.get(tailRow.key);
  if (count === undefined) return {};
  return {
    onSteer,
    steerLabel:
      count === 0
        ? t("sessionSteerQueuedMessageNow")
        : t("sessionSteerQueuedThrough", {
            count: String(count),
            suffix: count === 1 ? "" : "s",
          }),
  };
}

/** Compact operations and effort-changing turns cannot join the current turn. */
function canSteerDeferred(deferred: DeferredMessage): boolean {
  return !deferred.metadata?.turnEffort && deferred.operation !== "compact";
}

function ClearloopProgressBadge({
  progress,
}: {
  progress: NonNullable<DeferredMessage["clearloop"]>;
}) {
  const { t } = useI18n();
  const loopCounts = {
    completed: String(progress.completed),
    total: String(progress.total),
  };
  return (
    <Badge
      shape="count"
      size="small"
      emphasis="solid"
      className={styles.clearloopBadge}
      role="img"
      aria-label={t("clearloopProgress", loopCounts)}
      tooltip={t("clearloopIterationBadgeTitle", loopCounts)}
    >
      {loopCounts.completed}/{loopCounts.total}
    </Badge>
  );
}

/** Actions of a queued message held back after a server restart. */
function RecoveredDeferredActions({
  tailRow,
  context: {
    onResumeRecoveredDeferred,
    onSteerRecoveredDeferred,
    onDeleteRecoveredDeferred,
  },
}: {
  tailRow: DeferredTailRow;
  context: ComposerTailRowContext;
}) {
  const { t } = useI18n();
  const { message: deferred, recoveredQueueId } = tailRow;
  const steerQueuedLabel = steerQueuedMessageLabel(tailRow, t);
  return (
    <div className={styles.deferredMessageActions}>
      <CopyTextButton
        text={deferred.content}
        label={t("sessionQueuedCopy")}
        variant="ghost"
        size="small"
        showTextLabel
        onClick={(event) => event.stopPropagation()}
      />
      {recoveredQueueId &&
      onSteerRecoveredDeferred &&
      canSteerDeferred(deferred) ? (
        <Button
          size="small"
          onClick={() => onSteerRecoveredDeferred(recoveredQueueId)}
          aria-label={steerQueuedLabel}
          title={steerQueuedLabel}
        >
          <PlayIcon />
          <span>{t("sessionSteerNow")}</span>
        </Button>
      ) : null}
      {tailRow.allowsRecoveredResume &&
      recoveredQueueId &&
      onResumeRecoveredDeferred ? (
        <Button
          size="small"
          onClick={() => onResumeRecoveredDeferred(recoveredQueueId)}
          aria-label={t("sessionRecoveredQueuedResume")}
          title={t("sessionRecoveredQueuedResume")}
        >
          <PlayIcon />
          <span>{t("sessionRecoveredQueuedResumeShort")}</span>
        </Button>
      ) : null}
      {tailRow.allowsRecoveredDelete &&
      recoveredQueueId &&
      onDeleteRecoveredDeferred ? (
        <Button
          variant="danger-outline"
          size="small"
          onClick={() => onDeleteRecoveredDeferred(recoveredQueueId)}
          aria-label={t("sessionRecoveredQueuedDelete")}
          title={t("sessionRecoveredQueuedDelete")}
        >
          <XIcon />
          <span>{t("sessionRecoveredQueuedDeleteShort")}</span>
        </Button>
      ) : null}
    </div>
  );
}

function deferredCancelAction(
  tailRow: DeferredTailRow,
  {
    onCancelDeferred,
    onCancelClearloop,
  }: Pick<ComposerTailRowContext, "onCancelDeferred" | "onCancelClearloop">,
): (() => void) | undefined {
  const deferred = tailRow.message;
  if (
    tailRow.allowsDeferredCancel &&
    deferred.cancellable !== false &&
    onCancelDeferred
  ) {
    return () => onCancelDeferred(deferred.tempId as string);
  }
  return deferred.yaCommand === "clearloop" && onCancelClearloop
    ? onCancelClearloop
    : undefined;
}

/** Actions of a message waiting in the live session's queue. */
function QueuedDeferredActions({
  tailRow,
  context,
}: {
  tailRow: DeferredTailRow;
  context: ComposerTailRowContext;
}) {
  const { t } = useI18n();
  const {
    composerEditAvailabilityStore,
    onEditDeferred,
    onDeliverDeferredWithoutCompaction,
  } = context;
  const deferred = tailRow.message;
  const { tempId } = deferred;
  return (
    <>
      {deferred.operation !== "compact" &&
      deferred.compactionGate?.state === "failed" &&
      tempId &&
      onDeliverDeferredWithoutCompaction ? (
        <Button
          size="small"
          onClick={() => onDeliverDeferredWithoutCompaction(tempId)}
          title={t("sessionQueuedSendWithoutCompactingTitle")}
        >
          <PlayIcon />
          <span>{t("sessionQueuedSendWithoutCompacting")}</span>
        </Button>
      ) : null}
      <QueuedMessageActions
        variant="session"
        text={deferred.content}
        composerEditAvailabilityStore={composerEditAvailabilityStore}
        onEdit={
          !tailRow.isYaCommand &&
          deferred.operation !== "compact" &&
          tempId &&
          onEditDeferred
            ? () => onEditDeferred(tempId)
            : undefined
        }
        {...queuedSteerAction(tailRow, context, t)}
        onCancel={deferredCancelAction(tailRow, context)}
        cancelLabel={
          deferred.yaCommand === "clearloop" ? t("clearloopCancel") : undefined
        }
      />
    </>
  );
}

function renderDeferredRow(
  tailRow: DeferredTailRow,
  context: ComposerTailRowContext,
  t: TranslationFn,
) {
  const deferred = tailRow.message;
  const isClearloop = deferred.yaCommand === "clearloop";
  return (
    <ComposerTailRowFrame
      key={tailRow.key}
      tailRow={tailRow}
      nowMs={context.nowMs}
    >
      <div
        className={`${promptStyles.messageUserPrompt} ${styles.queuedBubble}`}
        data-message-user-prompt
        title={isClearloop ? deferred.content : undefined}
      >
        {isClearloop && deferred.clearloop ? (
          <ClearloopProgressBadge progress={deferred.clearloop} />
        ) : null}
        <LinkifiedText text={deferred.content} />
      </div>
      <ComposerTailAttachments attachments={deferred.attachments} />
      <div className={styles.deferredMessageFooter}>
        <span
          className={styles.deferredMessageStatus}
          title={deferredRowStatusTitle(tailRow, t)}
        >
          {deferredRowStatus(tailRow, context.nowMs, t)}
        </span>
        <QueuedEffortBadge
          modifier={deferred.metadata?.turnEffort}
          context={context.queuedEffortContext}
        />
        {tailRow.showAttachmentCountBadge ? (
          <QueuedAttachmentCount count={deferred.attachmentCount} />
        ) : null}
        {tailRow.isRecovered ? (
          <RecoveredDeferredActions tailRow={tailRow} context={context} />
        ) : (
          <QueuedDeferredActions tailRow={tailRow} context={context} />
        )}
      </div>
    </ComposerTailRowFrame>
  );
}

/** The pending, queued and Project Queue rows below the transcript. */
export function ComposerTailRows({
  composerTailRows,
  ...props
}: ComposerTailRowsProps) {
  const { t } = useI18n();
  const context: ComposerTailRowContext = {
    ...props,
    steerThroughCounts: props.steersRegularQueued
      ? queuedSteerThroughCounts(composerTailRows)
      : undefined,
  };
  return composerTailRows.map((tailRow) => {
    switch (tailRow.kind) {
      case "pending":
        return renderPendingRow(tailRow, context.nowMs);
      case "project-queue":
        return renderProjectQueueRow(tailRow, context, t);
      case "deferred":
        return renderDeferredRow(tailRow, context, t);
    }
    return null;
  });
}
