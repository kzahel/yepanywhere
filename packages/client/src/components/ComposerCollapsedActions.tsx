import type { ComponentProps, Ref } from "react";
import { useI18n } from "../i18n";
import type {
  describeCollapsedAction,
  describeCollapsedControls,
} from "../lib/composerActionPresentation";
import actionStyles from "./ComposerActions.module.css";
import { DeliveryGlyph } from "./DeliveryGlyph";
import styles from "./MessageInput.module.css";
import { VoiceInputButton, type VoiceInputButtonRef } from "./VoiceInputButton";
import voiceStyles from "./VoiceInputButton.module.css";

/** The collapsed message box's line count, microphone and send button. */
export function ComposerCollapsedActions({
  controls,
  action,
  voiceRef,
  voiceProps,
  disabled,
  canSubmit,
}: {
  controls: ReturnType<typeof describeCollapsedControls>;
  action: ReturnType<typeof describeCollapsedAction>;
  voiceRef: Ref<VoiceInputButtonRef>;
  voiceProps: ComponentProps<typeof VoiceInputButton>;
  disabled: boolean | undefined;
  canSubmit: boolean;
}) {
  const { t } = useI18n();
  return (
    <>
      {controls.showSideActions && (
        <div className={styles.messageInputCollapsedSideActions}>
          {controls.showLineCount && (
            <span
              className={styles.messageInputCollapsedLineCount}
              title={t("messageInputCollapsedLineCount", {
                count: String(controls.lineCount),
              })}
            >
              {t("messageInputCollapsedLineCount", {
                count: String(controls.lineCount),
              })}
            </span>
          )}
          {controls.showDesktopMicrophone && (
            <VoiceInputButton
              ref={voiceRef}
              {...voiceProps}
              className={voiceStyles.messageInputCollapsedMic}
            />
          )}
        </div>
      )}

      <div
        className={`${styles.messageInputCollapsedActions}${controls.showMicrophone ? ` ${styles.collapsedActionsWithMicrophone}` : ""}`}
      >
        {controls.showMicrophone && (
          <VoiceInputButton
            ref={voiceRef}
            {...voiceProps}
            className={voiceStyles.messageInputCollapsedMic}
          />
        )}
        {controls.showSendAction && (
          <button
            type="button"
            onClick={action.onClick}
            disabled={disabled || !canSubmit}
            className={`${actionStyles.sendButton} ${styles.messageInputCollapsedSend}`}
            data-send-button
            aria-label={action.label}
            title={action.label}
          >
            <DeliveryGlyph className={actionStyles.sendIcon}>
              {action.icon}
            </DeliveryGlyph>
          </button>
        )}
      </div>
    </>
  );
}
