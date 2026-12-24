import type { RefObject } from "react";
import type { SessionToolbarVisibility } from "../hooks/useSessionToolbarPresence";
import type { useI18n } from "../i18n";
import type { SpeechCommitOutcome } from "../lib/speechDraftTransaction";
import type { SpeechMethodId } from "../lib/speechProviders/methods";
import type {
  SpeechSmartTurnSettings,
  SpeechTranscriptionContext,
  SpeechTranscriptionResultMetadata,
  SpeechTranscriptionSettlement,
} from "../lib/speechProviders/SpeechProvider";
import type { ToolbarControlPlacement } from "./composerToolbarPlacement";
import type { FilterOption } from "./FilterDropdown";
import { MicrophoneIcon } from "./MicrophoneIcon";
import { SpeechControlMenu } from "./SpeechControlMenu";
import {
  VoiceInputButton,
  type SpeechCycleSettlement,
  type SpeechPendingKind,
  type VoiceInputButtonRef,
} from "./VoiceInputButton";
import voiceStyles from "./VoiceInputButton.module.css";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

type ToolbarVoiceButtonControl =
  | {
      kind: "live";
      ref?: RefObject<VoiceInputButtonRef | null>;
      onTranscript: (
        transcript: string,
        metadata?: SpeechTranscriptionResultMetadata,
      ) => SpeechCommitOutcome | undefined;
      onInterimTranscript: (transcript: string) => void;
      onListeningStart?: () => void;
      onListeningStop?: () => boolean | undefined;
      onPendingSpeechChange?: (
        kind: SpeechPendingKind | null,
        settlement?: SpeechCycleSettlement,
      ) => void;
      onTranscriptionSettled?: (
        settlement: SpeechTranscriptionSettlement,
      ) => void;
      showWaveform?: boolean;
      disabled?: boolean;
      speechMethod: SpeechMethodId | null;
      getTranscriptionContext?: () => SpeechTranscriptionContext | undefined;
      smartTurn?: SpeechSmartTurnSettings;
    }
  | {
      kind: "preview";
      disabled?: boolean;
    };

export interface ToolbarSpeechControl {
  showMethodSelector: boolean;
  methodOptions: FilterOption<SpeechMethodId>[];
  selectedMethod: SpeechMethodId | null;
  onMethodChange: (selected: string[]) => void;
  smartTurnSettings?: SpeechSmartTurnSettings;
  onSmartTurnSettingsChange?: (settings: SpeechSmartTurnSettings) => void;
  smartTurnDisabled?: boolean;
  voiceButton?: ToolbarVoiceButtonControl;
}

export function ToolbarMicrophone({
  t,
  visibility,
  speechControl,
  selectedSpeechMethod,
  toolbarControlMarker,
}: Pick<ToolbarControlPlacement, "toolbarControlMarker"> & {
  t: ToolbarTranslate;
  visibility: SessionToolbarVisibility;
  speechControl?: ToolbarSpeechControl | null;
  selectedSpeechMethod: SpeechMethodId | null;
}) {
  return (
    <>
      {visibility.microphone &&
        speechControl?.voiceButton?.kind === "preview" && (
          <SpeechControlMenu
            rootDataAttributes={toolbarControlMarker("microphone", true)}
            showMethodSelector={speechControl.showMethodSelector}
            methodOptions={speechControl.methodOptions}
            selectedMethod={selectedSpeechMethod}
            onMethodChange={speechControl.onMethodChange}
            smartTurnSettings={speechControl.smartTurnSettings}
            onSmartTurnSettingsChange={speechControl.onSmartTurnSettingsChange}
            smartTurnDisabled={speechControl.smartTurnDisabled}
            trigger={
              <button
                type="button"
                className={voiceStyles.voiceInputButton}
                data-voice-input-button
                disabled={speechControl.voiceButton.disabled}
                title={t("voiceInputStart" as never)}
                aria-label={t("voiceInputStartLabel" as never)}
              >
                <MicrophoneIcon />
              </button>
            }
          />
        )}
      {visibility.microphone &&
        speechControl?.voiceButton?.kind === "live" &&
        speechControl.voiceButton.ref && (
          <SpeechControlMenu
            rootDataAttributes={toolbarControlMarker("microphone", true)}
            showMethodSelector={speechControl.showMethodSelector}
            methodOptions={speechControl.methodOptions}
            selectedMethod={selectedSpeechMethod}
            onMethodChange={speechControl.onMethodChange}
            smartTurnSettings={speechControl.smartTurnSettings}
            onSmartTurnSettingsChange={speechControl.onSmartTurnSettingsChange}
            smartTurnDisabled={speechControl.smartTurnDisabled}
            onBeforeOpen={() => {
              if (speechControl.voiceButton?.kind !== "live") return;
              speechControl.voiceButton.onListeningStop?.();
              speechControl.voiceButton.ref?.current?.stopAndFinalize();
              speechControl.voiceButton.onInterimTranscript("");
            }}
            onBeforeCaptureChange={() => {
              if (speechControl.voiceButton?.kind !== "live") return;
              speechControl.voiceButton.onListeningStop?.();
              speechControl.voiceButton.ref?.current?.stopAndFinalize();
              speechControl.voiceButton.onInterimTranscript("");
            }}
            onPointerNearTrigger={() =>
              speechControl.voiceButton?.kind === "live"
                ? speechControl.voiceButton.ref?.current?.prewarm?.()
                : undefined
            }
            trigger={
              <VoiceInputButton
                ref={speechControl.voiceButton.ref}
                onTranscript={speechControl.voiceButton.onTranscript}
                onInterimTranscript={
                  speechControl.voiceButton.onInterimTranscript
                }
                onListeningStart={speechControl.voiceButton.onListeningStart}
                onListeningStop={speechControl.voiceButton.onListeningStop}
                onPendingSpeechChange={
                  speechControl.voiceButton.onPendingSpeechChange
                }
                onTranscriptionSettled={
                  speechControl.voiceButton.onTranscriptionSettled
                }
                disabled={speechControl.voiceButton.disabled}
                speechMethod={speechControl.voiceButton.speechMethod}
                getTranscriptionContext={
                  speechControl.voiceButton.getTranscriptionContext
                }
                smartTurn={speechControl.voiceButton.smartTurn}
                showWaveform={speechControl.voiceButton.showWaveform}
              />
            }
          />
        )}
    </>
  );
}
