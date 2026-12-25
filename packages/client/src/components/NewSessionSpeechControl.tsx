import type { Ref, RefObject } from "react";
import type { useComposerSpeechHandlers } from "../hooks/useComposerSpeechHandlers";
import type { NewSessionSpeechMethod } from "../hooks/useNewSessionSpeechMethod";
import type { SpeechTranscriptionContext } from "../lib/speechProviders/SpeechProvider";
import actionStyles from "./ComposerActions.module.css";
import { SpeechControlMenu } from "./SpeechControlMenu";
import { VoiceInputButton, type VoiceInputButtonRef } from "./VoiceInputButton";

/** The New Session microphone and its speech method menu. */
export function NewSessionSpeechControl({
  getTranscriptionContext,
  handlers: {
    handleInterimTranscript,
    handleListeningStart,
    handleListeningStop,
    handlePendingSpeechChange,
    handleTranscriptionSettled,
    handleVoiceTranscript,
  },
  isStarting,
  method: {
    activeSpeechSmartTurnSettings,
    handleSpeechMethodSelect,
    selectedSpeechMethod,
    setSpeechSmartTurnSettings,
    showSpeechMethodSelector,
    speechMethodOptions,
    supportsSelectedSpeechSmartTurn,
  },
  sharedVoiceRef,
  voiceButtonRef,
}: {
  getTranscriptionContext: () => SpeechTranscriptionContext;
  handlers: ReturnType<typeof useComposerSpeechHandlers>;
  isStarting: boolean;
  method: NewSessionSpeechMethod;
  /** Attaches the button to `voiceButtonRef` and to a second control. */
  sharedVoiceRef: Ref<VoiceInputButtonRef>;
  voiceButtonRef: RefObject<VoiceInputButtonRef | null>;
}) {
  return (
    <SpeechControlMenu
      showMethodSelector={showSpeechMethodSelector}
      methodOptions={speechMethodOptions}
      selectedMethod={selectedSpeechMethod}
      onMethodChange={handleSpeechMethodSelect}
      smartTurnSettings={activeSpeechSmartTurnSettings}
      onSmartTurnSettingsChange={
        supportsSelectedSpeechSmartTurn ? setSpeechSmartTurnSettings : undefined
      }
      smartTurnDisabled={isStarting}
      onBeforeOpen={() => {
        if (voiceButtonRef.current?.isListening) {
          voiceButtonRef.current.toggle();
        }
      }}
      onBeforeCaptureChange={() => {
        if (voiceButtonRef.current?.isListening) {
          voiceButtonRef.current.toggle();
        }
      }}
      onPointerNearTrigger={() => voiceButtonRef.current?.prewarm?.()}
      trigger={
        <VoiceInputButton
          ref={sharedVoiceRef}
          onTranscript={handleVoiceTranscript}
          onInterimTranscript={handleInterimTranscript}
          onListeningStart={handleListeningStart}
          onListeningStop={handleListeningStop}
          onPendingSpeechChange={handlePendingSpeechChange}
          onTranscriptionSettled={handleTranscriptionSettled}
          disabled={isStarting}
          className={actionStyles.toolbarButton}
          speechMethod={selectedSpeechMethod}
          getTranscriptionContext={getTranscriptionContext}
          smartTurn={activeSpeechSmartTurnSettings}
        />
      }
    />
  );
}
