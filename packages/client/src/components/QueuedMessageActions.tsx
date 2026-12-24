import { useSyncExternalStore } from "react";
import { useI18n } from "../i18n";
import type { ComposerEditAvailabilityStore } from "../lib/composerDraftSignal";
import styles from "./MessageList.module.css";
import { Button } from "./ui/Button";
import { CopyTextButton } from "./ui/CopyTextButton";

export function XIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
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
  );
}

function PencilIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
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
  );
}

export function PlayIcon({ size = 14 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m8 5 11 7-11 7V5Z" />
    </svg>
  );
}

interface QueuedMessageActionsProps {
  variant: "session" | "project";
  text: string;
  composerEditAvailabilityStore?: ComposerEditAvailabilityStore;
  itemCanEdit?: boolean;
  disabled?: boolean;
  onResume?: () => void;
  onEdit?: () => void;
  onSteer?: () => void;
  steerLabel?: string;
  onCancel?: () => void;
  /** Overrides the default cancel label (used by the /clearloop entry). */
  cancelLabel?: string;
}

const subscribeComposerEditAvailable = () => () => {};
const getComposerEditAvailable = () => true;

export function QueuedMessageActions({
  variant,
  text,
  composerEditAvailabilityStore,
  itemCanEdit = true,
  disabled = false,
  onResume,
  onEdit,
  onSteer,
  steerLabel,
  onCancel,
  cancelLabel: cancelLabelOverride,
}: QueuedMessageActionsProps) {
  const { t } = useI18n();
  const composerCanEdit = useSyncExternalStore(
    composerEditAvailabilityStore?.subscribe ?? subscribeComposerEditAvailable,
    composerEditAvailabilityStore?.getSnapshot ?? getComposerEditAvailable,
    getComposerEditAvailable,
  );
  const canEdit = itemCanEdit && composerCanEdit;
  const isProject = variant === "project";
  const editLabel = isProject
    ? t("projectQueueInlineEdit")
    : t("sessionQueuedEdit");
  const cancelLabel =
    cancelLabelOverride ??
    (isProject ? t("projectQueueInlineCancel") : t("sessionQueuedCancel"));

  return (
    <div className={styles.deferredMessageActions} data-queue-actions={variant}>
      <CopyTextButton
        text={text}
        label={isProject ? t("projectQueueInlineCopy") : t("sessionQueuedCopy")}
        variant="ghost"
        size="small"
        showTextLabel
        onClick={(event) => event.stopPropagation()}
      />
      {onResume ? (
        <Button size="small" disabled={disabled} onClick={onResume}>
          <PlayIcon />
          <span>{t("projectQueueResume")}</span>
        </Button>
      ) : null}
      {canEdit && onEdit ? (
        <Button
          size="small"
          disabled={disabled}
          onClick={onEdit}
          aria-label={editLabel}
          title={editLabel}
        >
          <PencilIcon />
          <span>{t("projectQueueEdit")}</span>
        </Button>
      ) : null}
      {onSteer ? (
        <Button
          size="small"
          disabled={disabled}
          onClick={onSteer}
          aria-label={steerLabel ?? t("sessionSteerQueuedMessageNow")}
          title={steerLabel ?? t("sessionSteerQueuedMessageNow")}
        >
          <PlayIcon />
          <span>{t("sessionSteerNow")}</span>
        </Button>
      ) : null}
      {onCancel ? (
        <Button
          variant="danger-outline"
          size="small"
          disabled={disabled}
          onClick={onCancel}
          aria-label={cancelLabel}
          title={cancelLabel}
        >
          <XIcon />
          <span>{t("projectQueueCancel")}</span>
        </Button>
      ) : null}
    </div>
  );
}
