import type { ComponentProps, Ref } from "react";
import type { useComposerDelivery } from "../hooks/useComposerDelivery";
import type { SessionToolbarVisibility } from "../hooks/useSessionToolbarPresence";
import { useI18n } from "../i18n";
import type {
  describeKeyboardPrimaryAction,
  KeyboardAlternateAction,
} from "../lib/composerActionPresentation";
import actionStyles from "./ComposerActions.module.css";
import { composerActionsStateClasses } from "./composerStateClasses";
import { DeliveryGlyph } from "./DeliveryGlyph";
import styles from "./MessageInput.module.css";
import { MessageInputKeyboardSlot } from "./MessageInputKeyboardSlot";
import {
  MessageInputToolbar,
  type MessageInputToolbarProps,
} from "./MessageInputToolbar";
import { NewSessionQueueMark } from "./NewSessionQueueMark";
import { SpeechPrefixActionCue } from "./SpeechPrefixActionCue";
import { VoiceInputButton, type VoiceInputButtonRef } from "./VoiceInputButton";

/** Names an action, adding the speech prefix the delivery will prepend. */
function usePrefixedLabels(speechPrefix: string | null) {
  const { t } = useI18n();
  return {
    t,
    describePrefixedDelivery: (action: string) =>
      speechPrefix
        ? t("speechPrefixDeliveryLabel", { action, prefix: speechPrefix })
        : action,
    describePrefixedTooltip: (tooltip: string) =>
      speechPrefix
        ? t("speechPrefixDeliveryTooltip", { tooltip, prefix: speechPrefix })
        : tooltip,
  };
}

function ProjectQueueActions({
  speechPrefix,
  disabled,
  showCurrentSession,
  showNewSession,
  shortcutAvailable,
  onProjectQueue,
  onProjectQueueNewSession,
}: {
  speechPrefix: string | null;
  disabled: boolean | undefined;
  showCurrentSession: boolean;
  showNewSession: boolean;
  shortcutAvailable: boolean;
  onProjectQueue: () => void;
  onProjectQueueNewSession: () => void;
}) {
  const { t, describePrefixedDelivery, describePrefixedTooltip } =
    usePrefixedLabels(speechPrefix);
  return (
    <>
      {showCurrentSession && (
        <MessageInputKeyboardSlot kind="projectQueue">
          <button
            type="button"
            className={`${actionStyles.messageInputKeyboardAction} ${actionStyles.messageInputKeyboardSecondary} ${actionStyles.projectQueueMode}`}
            data-message-input-keyboard-action
            data-message-input-keyboard-secondary
            data-project-queue-mode
            onPointerDown={(event) => event.preventDefault()}
            onClick={onProjectQueue}
            disabled={disabled}
            aria-label={describePrefixedDelivery(t("toolbarProjectQueueLabel"))}
            title={describePrefixedTooltip(
              shortcutAvailable
                ? t("toolbarProjectQueueTooltipWithShortcut")
                : t("toolbarProjectQueueTooltip"),
            )}
          >
            <DeliveryGlyph>⇥</DeliveryGlyph>
            {speechPrefix && <SpeechPrefixActionCue prefix={speechPrefix} />}
          </button>
        </MessageInputKeyboardSlot>
      )}
      {showNewSession && (
        <MessageInputKeyboardSlot kind="newSession">
          <button
            type="button"
            className={`${actionStyles.messageInputKeyboardAction} ${actionStyles.messageInputKeyboardSecondary} ${actionStyles.projectQueueMode} ${actionStyles.projectQueueNewSessionButton}`}
            data-project-queue-new-session-button
            data-message-input-keyboard-action
            data-message-input-keyboard-secondary
            data-project-queue-mode
            onPointerDown={(event) => event.preventDefault()}
            onClick={onProjectQueueNewSession}
            disabled={disabled}
            aria-label={describePrefixedDelivery(
              t("toolbarProjectQueueNewSessionLabel"),
            )}
            title={describePrefixedTooltip(
              t("toolbarProjectQueueNewSessionTooltip"),
            )}
          >
            <DeliveryGlyph>⇥</DeliveryGlyph>
            <NewSessionQueueMark />
            {speechPrefix && <SpeechPrefixActionCue prefix={speechPrefix} />}
          </button>
        </MessageInputKeyboardSlot>
      )}
    </>
  );
}

function AlternateAction({
  action,
  speechPrefix,
  disabled,
  forkWithoutSummary,
}: {
  action: KeyboardAlternateAction;
  speechPrefix: string | null;
  disabled: boolean | undefined;
  /** The fork's other route shows its name and takes no narrow slot. */
  forkWithoutSummary: boolean;
}) {
  const { describePrefixedDelivery, describePrefixedTooltip } =
    usePrefixedLabels(speechPrefix);
  const modeClass = composerActionsStateClasses[`${action.kind}-mode`] ?? "";
  if (forkWithoutSummary) {
    return (
      <button
        type="button"
        data-delivery-kind={action.kind}
        className={`${actionStyles.messageInputKeyboardAction} ${modeClass}`}
        data-message-input-keyboard-action
        onPointerDown={(event) => event.preventDefault()}
        onClick={action.onClick}
        disabled={disabled}
        aria-label={describePrefixedDelivery(action.label)}
        title={describePrefixedTooltip(action.label)}
      >
        <span>{action.displayLabel}</span>
        <DeliveryGlyph>{action.icon}</DeliveryGlyph>
        {speechPrefix && <SpeechPrefixActionCue prefix={speechPrefix} />}
      </button>
    );
  }
  return (
    <MessageInputKeyboardSlot kind="sessionAlternate">
      <button
        type="button"
        data-delivery-kind={action.kind}
        className={`${actionStyles.messageInputKeyboardAction} ${actionStyles.messageInputKeyboardSecondary} ${modeClass}`}
        data-message-input-keyboard-action
        data-message-input-keyboard-secondary
        onPointerDown={(event) => event.preventDefault()}
        onClick={action.onClick}
        disabled={disabled}
        aria-label={describePrefixedDelivery(action.label)}
        title={describePrefixedTooltip(action.label)}
      >
        <DeliveryGlyph>{action.icon}</DeliveryGlyph>
        {speechPrefix && <SpeechPrefixActionCue prefix={speechPrefix} />}
      </button>
    </MessageInputKeyboardSlot>
  );
}

function PrimaryAction({
  action,
  speechPrefix,
  disabled,
  besideWaveform,
  onDeliver,
  onOptions,
}: {
  action: ReturnType<typeof describeKeyboardPrimaryAction>;
  speechPrefix: string | null;
  disabled: boolean | undefined;
  besideWaveform: boolean;
  onDeliver: () => void;
  onOptions: (() => void) | undefined;
}) {
  const { describePrefixedDelivery, describePrefixedTooltip } =
    usePrefixedLabels(speechPrefix);
  return (
    <button
      type="button"
      data-delivery-kind={action.kind}
      className={`${actionStyles.messageInputKeyboardAction} ${actionStyles.messageInputKeyboardPrimary} ${composerActionsStateClasses[`${action.kind}-mode`] ?? ""}${besideWaveform ? ` ${styles.keyboardPrimaryWithWaveform}` : ""}`}
      data-message-input-keyboard-action
      data-message-input-keyboard-primary
      onPointerDown={(event) => event.preventDefault()}
      onClick={onDeliver}
      onContextMenu={
        onOptions
          ? (event) => {
              event.preventDefault();
              onOptions();
            }
          : undefined
      }
      disabled={disabled}
      aria-label={describePrefixedDelivery(action.label)}
      title={describePrefixedTooltip(action.label)}
    >
      {action.displayLabel && (
        <span
          className={actionStyles.messageInputKeyboardPrimaryLabel}
          data-message-input-keyboard-primary-label
        >
          {action.displayLabel}
        </span>
      )}
      <DeliveryGlyph className={actionStyles.messageInputKeyboardPrimaryIcon}>
        {action.icon}
      </DeliveryGlyph>
      {speechPrefix && <SpeechPrefixActionCue prefix={speechPrefix} />}
    </button>
  );
}

/** Tab for a `!!` draft, since touch keyboards have no Tab key. */
function BangTabAction({
  disabled,
  onComplete,
}: {
  disabled: boolean | undefined;
  onComplete: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={`${actionStyles.messageInputKeyboardAction} ${actionStyles.messageInputKeyboardSecondary} ${actionStyles.bangTabMode}`}
      data-message-input-keyboard-action
      data-message-input-keyboard-secondary
      onPointerDown={(event) => event.preventDefault()}
      onClick={onComplete}
      disabled={disabled}
      aria-label={t("bangTabCompleteLabel")}
      title={t("bangTabCompleteLabel")}
    >
      <span>Tab</span>
      <DeliveryGlyph>⇥</DeliveryGlyph>
    </button>
  );
}

/**
 * Touch-keyboard opener for the recall drawer, where there is no Ctrl+↑.
 * Opens over the same prefix-matched turns (empty draft → all). Hidden by
 * default via the composerRecall toolbar control; Ctrl+↑ is unaffected by
 * the setting. See topics/composer-recall-drawer.md.
 */
function RecallAction({
  disabled,
  onOpen,
}: {
  disabled: boolean | undefined;
  onOpen: () => void;
}) {
  const { t } = useI18n();
  return (
    <button
      type="button"
      className={`${actionStyles.messageInputKeyboardAction} ${actionStyles.messageInputKeyboardSecondary} `}
      data-composer-recall-open=""
      data-message-input-keyboard-action
      data-message-input-keyboard-secondary
      onPointerDown={(event) => event.preventDefault()}
      onClick={onOpen}
      disabled={disabled}
      aria-label={t("composerRecallOpenButton")}
      title={t("composerRecallOpenButton")}
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <path d="M3 3v5h5" />
        <path d="M3.05 13A9 9 0 1 0 6 5.3L3 8" />
        <path d="M12 7v5l3 3" />
      </svg>
    </button>
  );
}

/**
 * The message box's compact action row while a touch keyboard is open: the
 * microphone, the deliveries that fit, and a panel with the full toolbar.
 */
export function ComposerKeyboardActions({
  toolbarProps,
  visibility,
  moreOpen,
  onToggleMore,
  voiceRef,
  voiceProps,
  waveformActive,
  onWaveformActiveChange,
  disabled,
  speechPrefix,
  forkMode,
  forkWithoutSummary,
  supportsSteering,
  canProjectQueue,
  canProjectQueueNewSession,
  projectQueueShortcutAvailable,
  primaryAction,
  alternateAction,
  delivery,
  hasBangQuery,
  onBangTabComplete,
  canRecall,
  onOpenRecall,
}: {
  toolbarProps: MessageInputToolbarProps;
  visibility: SessionToolbarVisibility;
  moreOpen: boolean;
  onToggleMore: () => void;
  voiceRef: Ref<VoiceInputButtonRef>;
  voiceProps: ComponentProps<typeof VoiceInputButton>;
  waveformActive: boolean;
  onWaveformActiveChange: (active: boolean) => void;
  disabled: boolean | undefined;
  speechPrefix: string | null;
  forkMode: boolean;
  forkWithoutSummary: boolean;
  supportsSteering: boolean;
  canProjectQueue: boolean;
  canProjectQueueNewSession: boolean;
  projectQueueShortcutAvailable: boolean;
  primaryAction: ReturnType<typeof describeKeyboardPrimaryAction>;
  alternateAction: KeyboardAlternateAction | null;
  delivery: ReturnType<typeof useComposerDelivery>;
  hasBangQuery: boolean;
  onBangTabComplete: () => void;
  canRecall: boolean;
  onOpenRecall: () => void;
}) {
  const { t } = useI18n();
  // Render session actions only when they are useful, so a neighboring visible
  // action can absorb their space while the session is inactive.
  const showAlternateAction = forkMode ? forkWithoutSummary : supportsSteering;
  return (
    <div
      className={styles.messageInputKeyboardCompact}
      data-message-input-keyboard-compact
    >
      {moreOpen && (
        <div
          id="message-input-keyboard-more-controls"
          className={styles.messageInputKeyboardMorePanel}
          data-message-input-keyboard-more-panel
          role="toolbar"
          aria-label={t("toolbarOverflowMenu")}
          onPointerDown={(event) => event.preventDefault()}
        >
          <MessageInputToolbar
            {...toolbarProps}
            onProjectQueue={undefined}
            onProjectQueueNewSession={undefined}
            hidePrimaryDeliveryActions
            hideVoiceInput
          />
        </div>
      )}
      <div
        data-message-input-keyboard-actions
        className={`${actionStyles.messageInputKeyboardActions}${forkWithoutSummary ? ` ${actionStyles.hasAlternate}` : ""}`}
      >
        <button
          type="button"
          className={`${styles.messageInputKeyboardMore}${moreOpen ? ` ${styles["is-open"]}` : ""}`}
          data-message-input-keyboard-more
          onPointerDown={(event) => event.preventDefault()}
          onClick={onToggleMore}
          aria-label={t("toolbarOverflowMenu")}
          aria-expanded={moreOpen}
          aria-controls="message-input-keyboard-more-controls"
          title={t("toolbarOverflowMenu")}
        >
          <span aria-hidden="true">...</span>
        </button>
        {visibility.microphone && (
          <div
            className={`${actionStyles.messageInputKeyboardSecondarySlot} ${styles.keyboardSpeechSlot}${visibility.waveform ? ` ${styles.keyboardSpeechSlotWithWaveform}` : ""}`}
            data-message-input-keyboard-secondary-slot
            data-waveform-reserved={visibility.waveform || undefined}
            data-waveform-active={waveformActive || undefined}
            onPointerDown={(event) => event.preventDefault()}
          >
            <VoiceInputButton
              ref={voiceRef}
              {...voiceProps}
              showWaveform={visibility.waveform}
              inlineWaveform={visibility.waveform}
              onWaveformActiveChange={
                visibility.waveform ? onWaveformActiveChange : undefined
              }
              className={`${actionStyles.messageInputKeyboardAction} ${actionStyles.messageInputKeyboardSecondary}`}
            />
          </div>
        )}
        <ProjectQueueActions
          speechPrefix={speechPrefix}
          disabled={disabled}
          showCurrentSession={
            !forkMode && visibility.projectQueue && canProjectQueue
          }
          showNewSession={
            !forkMode &&
            visibility.projectQueueNewSessionShortcut &&
            canProjectQueueNewSession
          }
          shortcutAvailable={projectQueueShortcutAvailable}
          onProjectQueue={delivery.handleProjectQueuePointerDelivery}
          onProjectQueueNewSession={
            delivery.handleProjectQueueNewSessionPointerDelivery
          }
        />
        {showAlternateAction && alternateAction && (
          <AlternateAction
            action={alternateAction}
            speechPrefix={speechPrefix}
            disabled={disabled}
            forkWithoutSummary={forkWithoutSummary}
          />
        )}
        {hasBangQuery && (
          <BangTabAction disabled={disabled} onComplete={onBangTabComplete} />
        )}
        {visibility.composerRecall && canRecall && !hasBangQuery && (
          <RecallAction disabled={disabled} onOpen={onOpenRecall} />
        )}
        <PrimaryAction
          action={primaryAction}
          speechPrefix={speechPrefix}
          disabled={disabled}
          besideWaveform={visibility.waveform}
          onDeliver={delivery.handlePrimaryPointerDelivery}
          onOptions={toolbarProps.onSendOptions}
        />
      </div>
    </div>
  );
}
