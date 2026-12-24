import type {
  ProjectQueueItemStatus,
  SessionQueuedMessageSummary,
  UploadedFile,
} from "@yep-anywhere/shared";
import { useI18n } from "../i18n";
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

interface ComposerTailRowsProps {
  composerTailRows: ComposerTailDisplayRow<
    PendingMessage,
    DeferredMessage,
    InlineProjectQueueMessage
  >[];
  nowMs: number;
  queuedEffortContext?: QueuedEffortContext;
  composerEditAvailabilityStore?: ComposerEditAvailabilityStore;
  projectQueueDispatchPaused: boolean;
  projectQueueDispatchMutating: boolean;
  onCancelDeferred?: (tempId: string) => void;
  onCancelClearloop?: () => void;
  onEditDeferred?: (tempId: string) => void;
  onSteerDeferred?: (tempId: string) => void;
  onDeliverDeferredWithoutCompaction?: (tempId: string) => void;
  onResumeRecoveredDeferred?: (queueId: string) => void;
  onSteerRecoveredDeferred?: (queueId: string) => void;
  onDeleteRecoveredDeferred?: (queueId: string) => void;
  onCancelProjectQueueMessage?: (itemId: string) => void;
  onEditProjectQueueMessage?: (itemId: string) => void;
  onSteerProjectQueueMessage?: (itemId: string) => void;
  onResumeProjectQueueDispatch?: () => void;
}

/**
 * The pending, queued and Project Queue rows below the transcript. One
 * component draws every kind: a pending message keeps its key when it becomes
 * a queued one, so its row must stay the same element type to keep its DOM.
 */
export function ComposerTailRows({
  composerTailRows,
  nowMs,
  queuedEffortContext,
  composerEditAvailabilityStore,
  projectQueueDispatchPaused,
  projectQueueDispatchMutating,
  onCancelDeferred,
  onCancelClearloop,
  onEditDeferred,
  onSteerDeferred,
  onDeliverDeferredWithoutCompaction,
  onResumeRecoveredDeferred,
  onSteerRecoveredDeferred,
  onDeleteRecoveredDeferred,
  onCancelProjectQueueMessage,
  onEditProjectQueueMessage,
  onSteerProjectQueueMessage,
  onResumeProjectQueueDispatch,
}: ComposerTailRowsProps) {
  const { t } = useI18n();
  return composerTailRows.map((tailRow) => {
    const { hasMessageAge, showAgeByDefault, timestampMs } = tailRow;

    if (tailRow.kind === "pending") {
      const pending = tailRow.message;
      return (
        <div
          key={tailRow.key}
          className={`${promptStyles.pendingMessage} ${itemStyles.messageRenderRow} ${hasMessageAge ? `${itemStyles["has-message-age"]}` : ""} ${showAgeByDefault ? `${itemStyles["is-message-age-visible"]}` : ""}`}
          data-pending-message
          data-message-render-row
          data-has-message-age={hasMessageAge || undefined}
          data-is-message-age-visible={showAgeByDefault || undefined}
        >
          <div
            className={itemStyles.messageRenderContent}
            data-message-render-content
          >
            <div
              className={`${promptStyles.messageUserPrompt} ${promptStyles.pendingMessageBubble}`}
              data-message-user-prompt
              data-pending-message-bubble
            >
              <LinkifiedText text={pending.content} />
            </div>
            {pending.attachments?.length ? (
              <div
                className={messageInputStyles.attachmentList}
                data-attachment-list
              >
                {pending.attachments.map((file) => (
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
            ) : null}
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
          </div>
          <MessageAge timestampMs={timestampMs} nowMs={nowMs} />
        </div>
      );
    }

    if (tailRow.kind === "project-queue") {
      const projectQueue = tailRow.message;
      const projectQueueStatus =
        tailRow.projectQueueStatusKind === "dispatching"
          ? t("projectQueueInlineStatusDispatching", {
              position: projectQueue.projectPosition,
            })
          : tailRow.projectQueueStatusKind === "failed"
            ? t("projectQueueInlineStatusFailed", {
                position: projectQueue.projectPosition,
              })
            : t("projectQueueInlineStatusQueued", {
                position: projectQueue.projectPosition,
              });
      return (
        <div
          key={tailRow.key}
          className={`${styles.deferredMessage} ${itemStyles.messageRenderRow} ${hasMessageAge ? `${itemStyles["has-message-age"]}` : ""} ${showAgeByDefault ? `${itemStyles["is-message-age-visible"]}` : ""}`}
          data-deferred-message
          data-message-render-row
          data-has-message-age={hasMessageAge || undefined}
          data-is-message-age-visible={showAgeByDefault || undefined}
        >
          <div
            className={itemStyles.messageRenderContent}
            data-message-render-content
          >
            <div
              className={`${promptStyles.messageUserPrompt} ${styles.queuedBubble} ${styles.projectQueueBubble}`}
              data-message-user-prompt
            >
              <LinkifiedText text={projectQueue.content} />
            </div>
            {projectQueue.attachments?.length ? (
              <div
                className={messageInputStyles.attachmentList}
                data-attachment-list
              >
                {projectQueue.attachments.map((file) => (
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
            ) : null}
            <div className={styles.deferredMessageFooter}>
              <span
                className={`${styles.deferredMessageStatus} ${styles.projectQueueInlineMessageStatus}`}
              >
                {projectQueueStatus}
              </span>
              {tailRow.showAttachmentCountBadge ? (
                <span
                  className={styles.deferredMessageAttachments}
                  title={`${projectQueue.attachmentCount} attachment${
                    projectQueue.attachmentCount === 1 ? "" : "s"
                  } queued`}
                  role="img"
                  aria-label={`${projectQueue.attachmentCount} attachment${
                    projectQueue.attachmentCount === 1 ? "" : "s"
                  } queued`}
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
                  <span>{projectQueue.attachmentCount}</span>
                </span>
              ) : null}
              {projectQueue.lastError && (
                <Banner tone="error" compact>
                  {projectQueue.lastError}
                </Banner>
              )}
              <QueuedMessageActions
                variant="project"
                text={projectQueue.content}
                composerEditAvailabilityStore={composerEditAvailabilityStore}
                itemCanEdit={projectQueue.canEdit !== false}
                disabled={
                  projectQueue.isMutating || projectQueueDispatchMutating
                }
                onResume={
                  projectQueueDispatchPaused
                    ? onResumeProjectQueueDispatch
                    : undefined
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
            </div>
          </div>
          <MessageAge timestampMs={timestampMs} nowMs={nowMs} />
        </div>
      );
    }

    const deferred = tailRow.message;
    const recoveredQueueId = tailRow.recoveredQueueId;
    const isClearloop = deferred.yaCommand === "clearloop";
    const loopCounts = deferred.clearloop && {
      completed: String(deferred.clearloop.completed),
      total: String(deferred.clearloop.total),
    };
    const deferredStatus = tailRow.isRecovered
      ? t("sessionRecoveredQueuedPaused")
      : isClearloop
        ? deferred.clearloop && (
            <ClearloopCountdown progress={deferred.clearloop} />
          )
        : tailRow.isYaCommand
          ? t("sessionQueuedYaCommandAfterTurn")
          : deferred.compactionGate?.state === "compacting"
            ? t(
                deferred.operation === "compact"
                  ? "queuedCompactRunning"
                  : "sessionQueuedCompactingFirst",
              )
            : deferred.compactionGate?.state === "unconfirmed"
              ? t("queuedCompactUnconfirmed")
              : deferred.compactionGate?.state === "failed"
                ? t("sessionQueuedCompactionFailed")
                : getDeferredMessageStatus({
                    isPatient: tailRow.isPatient,
                    lanePosition: tailRow.lanePosition,
                    timestampMs,
                    nowMs,
                  });
    const earlierPatientCount = tailRow.lanePosition?.patientIndex ?? 0;
    const steerQueuedLabel =
      earlierPatientCount > 0
        ? t("sessionSteerQueuedMessageThrough", {
            count: String(earlierPatientCount),
            suffix: earlierPatientCount === 1 ? "" : "s",
          })
        : t("sessionSteerQueuedMessageNow");
    return (
      <div
        key={tailRow.key}
        className={`${styles.deferredMessage} ${itemStyles.messageRenderRow} ${hasMessageAge ? `${itemStyles["has-message-age"]}` : ""} ${showAgeByDefault ? `${itemStyles["is-message-age-visible"]}` : ""}`}
        data-deferred-message
        data-message-render-row
        data-has-message-age={hasMessageAge || undefined}
        data-is-message-age-visible={showAgeByDefault || undefined}
      >
        <div
          className={itemStyles.messageRenderContent}
          data-message-render-content
        >
          <div
            className={`${promptStyles.messageUserPrompt} ${styles.queuedBubble}`}
            data-message-user-prompt
            title={isClearloop ? deferred.content : undefined}
          >
            {isClearloop && loopCounts ? (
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
            ) : null}
            <LinkifiedText text={deferred.content} />
          </div>
          {deferred.attachments?.length ? (
            <div
              className={messageInputStyles.attachmentList}
              data-attachment-list
            >
              {deferred.attachments.map((file) => (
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
          ) : null}
          <div className={styles.deferredMessageFooter}>
            <span
              className={styles.deferredMessageStatus}
              title={
                tailRow.isRecovered
                  ? t("sessionRecoveredQueuedPausedTitle")
                  : deferred.compactionGate?.reason
                    ? deferred.compactionGate.reason
                    : tailRow.isPatient
                      ? "Patient queue waits for verified quiet. Regular queued messages may pass it."
                      : undefined
              }
            >
              {deferredStatus}
            </span>
            <QueuedEffortBadge
              modifier={deferred.metadata?.turnEffort}
              context={queuedEffortContext}
            />
            {tailRow.showAttachmentCountBadge ? (
              <span
                className={styles.deferredMessageAttachments}
                title={`${deferred.attachmentCount} attachment${
                  deferred.attachmentCount === 1 ? "" : "s"
                } queued`}
                role="img"
                aria-label={`${deferred.attachmentCount} attachment${
                  deferred.attachmentCount === 1 ? "" : "s"
                } queued`}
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
                <span>{deferred.attachmentCount}</span>
              </span>
            ) : null}
            {tailRow.isRecovered ? (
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
                !deferred.metadata?.turnEffort &&
                deferred.operation !== "compact" ? (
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
            ) : (
              <>
                {deferred.operation !== "compact" &&
                deferred.compactionGate?.state === "failed" &&
                deferred.tempId &&
                onDeliverDeferredWithoutCompaction ? (
                  <Button
                    size="small"
                    onClick={() =>
                      onDeliverDeferredWithoutCompaction(
                        deferred.tempId as string,
                      )
                    }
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
                    deferred.tempId &&
                    onEditDeferred
                      ? () => onEditDeferred(deferred.tempId as string)
                      : undefined
                  }
                  onSteer={
                    tailRow.isPatient &&
                    deferred.tempId &&
                    onSteerDeferred &&
                    !deferred.metadata?.turnEffort &&
                    deferred.operation !== "compact"
                      ? () => onSteerDeferred(deferred.tempId as string)
                      : undefined
                  }
                  steerLabel={steerQueuedLabel}
                  onCancel={
                    tailRow.allowsDeferredCancel &&
                    deferred.cancellable !== false &&
                    onCancelDeferred
                      ? () => onCancelDeferred(deferred.tempId as string)
                      : isClearloop && onCancelClearloop
                        ? onCancelClearloop
                        : undefined
                  }
                  cancelLabel={isClearloop ? t("clearloopCancel") : undefined}
                />
              </>
            )}
          </div>
        </div>
        <MessageAge timestampMs={timestampMs} nowMs={nowMs} />
      </div>
    );
  });
}
