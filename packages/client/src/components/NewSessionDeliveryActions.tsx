import { useI18n } from "../i18n";
import type { NewSessionStartHandler } from "../lib/newSessionStart";
import actionStyles from "./ComposerActions.module.css";
import { DeliveryGlyph } from "./DeliveryGlyph";
import styles from "./NewSessionForm.module.css";
import { NewSessionShortcutsHelp } from "./NewSessionShortcutsHelp";
import { SpeechPrefixActionCue } from "./SpeechPrefixActionCue";

/** The New Session composer's shortcut help, Project Queue and Start buttons. */
export function NewSessionDeliveryActions({
  canStart,
  canQueueProjectSession,
  compact,
  fullPane,
  handleQueueProjectSession,
  handleStartSession,
  isStarting,
  manualDeliverySpeechPrefix,
  projectQueueNewSessionTitle,
  showProjectQueue,
  showShortcutsHelp,
  startLabel,
  templateBlocksDelivery,
}: {
  canStart: boolean;
  canQueueProjectSession: boolean;
  compact: boolean;
  fullPane: boolean;
  handleQueueProjectSession: (messageOverride?: unknown) => Promise<unknown>;
  handleStartSession: NewSessionStartHandler;
  isStarting: boolean;
  /** The speech prefix a manual delivery would add, stated on the buttons. */
  manualDeliverySpeechPrefix: string | null;
  projectQueueNewSessionTitle: string;
  showProjectQueue: boolean;
  showShortcutsHelp: boolean;
  startLabel: string;
  /** A template project is chosen or being made by its own action. */
  templateBlocksDelivery: boolean;
}) {
  const { t } = useI18n();
  const describePrefixedDelivery = (action: string) =>
    manualDeliverySpeechPrefix
      ? t("speechPrefixDeliveryLabel", {
          action,
          prefix: manualDeliverySpeechPrefix,
        })
      : action;
  const describePrefixedTooltip = (tooltip: string) =>
    manualDeliverySpeechPrefix
      ? t("speechPrefixDeliveryTooltip", {
          tooltip,
          prefix: manualDeliverySpeechPrefix,
        })
      : tooltip;
  return (
    <div
      className={`${styles.newSessionFormToolbarActions} ${styles.toolbarActions}`}
    >
      {showShortcutsHelp && (
        <NewSessionShortcutsHelp
          compact={compact}
          fullPane={fullPane}
          backgroundLabel={describePrefixedDelivery(
            t("sessionCreationBackgroundAction"),
          )}
        />
      )}
      {showProjectQueue && (
        <button
          type="button"
          onClick={handleQueueProjectSession}
          disabled={
            isStarting || templateBlocksDelivery || !canQueueProjectSession
          }
          className={`${actionStyles.sendButton} ${actionStyles.projectQueueButton} ${styles.newSessionProjectQueueButton}`}
          data-send-button
          data-new-session-project-queue-button
          data-project-queue-button
          aria-label={describePrefixedDelivery(t("toolbarProjectQueueLabel"))}
          title={describePrefixedTooltip(projectQueueNewSessionTitle)}
        >
          <DeliveryGlyph className={actionStyles.sendIcon}>⇥</DeliveryGlyph>
          {manualDeliverySpeechPrefix && (
            <SpeechPrefixActionCue prefix={manualDeliverySpeechPrefix} />
          )}
        </button>
      )}
      <button
        type="button"
        onClick={handleStartSession}
        disabled={isStarting || templateBlocksDelivery || !canStart}
        className={`${actionStyles.sendButton} ${styles.newSessionSubmitButton}`}
        data-new-session-submit-button
        data-send-button
        aria-label={describePrefixedDelivery(startLabel)}
        title={describePrefixedTooltip(startLabel)}
      >
        {isStarting ? (
          <span className={actionStyles.sendSpinner} />
        ) : (
          <svg
            className={`${actionStyles.sendIcon} ${styles.newSessionSubmitIcon}`}
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.25"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M12 19V5" />
            <path d="m5 12 7-7 7 7" />
          </svg>
        )}
        {!isStarting && manualDeliverySpeechPrefix && (
          <SpeechPrefixActionCue prefix={manualDeliverySpeechPrefix} />
        )}
      </button>
    </div>
  );
}
