import { type RefObject, useCallback, useEffect } from "react";
import type { VoiceInputButtonRef } from "../components/VoiceInputButton";
import type { SpeechTranscriptionContext } from "../lib/speechProviders/SpeechProvider";
import { textBeforeSpeechCursor } from "../lib/speechRecognition";
import type { useComposerDelivery } from "./useComposerDelivery";
import { useComposerSpeechHandlers } from "./useComposerSpeechHandlers";
import type { useComposerSpeechState } from "./useComposerSpeechState";
import type { DraftControls } from "./useDraftPersistence";
import type { useSubmissionComposition } from "./useSubmissionComposition";

/**
 * The in-session box's side of dictation: the shared speech handlers wired
 * to its delivery, draft timing and vocabulary, and the props every
 * microphone button of the box takes.
 */
export function useMessageInputDictation({
  speech,
  composition,
  delivery,
  controls,
  draftKey,
  projectId,
  sessionId,
  speechVocabulary,
  textareaRef,
  voiceButtonRef,
  noteSpeechAttribution,
  disabled,
}: {
  speech: ReturnType<typeof useComposerSpeechState>;
  composition: ReturnType<typeof useSubmissionComposition>;
  delivery: ReturnType<typeof useComposerDelivery>;
  controls: DraftControls;
  draftKey: string;
  projectId: string | undefined;
  sessionId: string | undefined;
  speechVocabulary:
    | { terms(): string[]; heard(text: string): void }
    | undefined;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  voiceButtonRef: RefObject<VoiceInputButtonRef | null>;
  noteSpeechAttribution: () => void;
  disabled: boolean | undefined;
}) {
  const {
    speechState,
    activeSpeechTargetIdRef,
    speechInsertionRangeRef,
    clearPendingSpeechFinal,
  } = speech;
  const { ensureSpeechTurnId, recordSpeechTranscriptionId, noteComposerEdit } =
    composition;
  const { pendingSpeechDeliveryRef } = delivery;

  const getTranscriptionContext =
    useCallback((): SpeechTranscriptionContext => {
      const draft = controls.getDraft();
      return {
        projectId,
        sessionId,
        draftKey,
        sessionTerms: speechVocabulary?.terms(),
        clientTurnId: ensureSpeechTurnId(),
        speechTargetId: activeSpeechTargetIdRef.current ?? undefined,
        textBeforeCursor: textBeforeSpeechCursor(
          draft,
          speechInsertionRangeRef.current,
          textareaRef.current,
        ),
      };
    }, [
      activeSpeechTargetIdRef,
      controls,
      draftKey,
      ensureSpeechTurnId,
      projectId,
      sessionId,
      speechInsertionRangeRef,
      speechVocabulary,
      textareaRef,
    ]);
  const getDetachedSpeechTransaction = useCallback(
    () => pendingSpeechDeliveryRef.current,
    [pendingSpeechDeliveryRef],
  );
  const noteHeardSpeech = useCallback(
    (transcript: string) => {
      speechVocabulary?.heard(transcript);
    },
    [speechVocabulary],
  );
  const {
    handleListeningStart,
    handleSpeechSelectionTarget,
    clearSpeechSelectionTarget,
    handleVoiceTranscript,
    handleListeningStop,
    handleInterimTranscript,
    handlePendingSpeechChange,
    handleTranscriptionSettled,
    handleCancelTranscription,
  } = useComposerSpeechHandlers({
    speechState,
    draftControls: controls,
    textareaRef,
    voiceButtonRef,
    pendingSpeechDeliveryRef,
    pendingSpeechDeliverySettledRef: delivery.pendingSpeechDeliverySettledRef,
    noteSpeechAttribution,
    maybeRunPendingSpeechDelivery: delivery.maybeRunPendingSpeechDelivery,
    abandonPendingDelivery: delivery.restorePendingSpeechDeliveryDraft,
    onSmartTurnSend: delivery.handleSmartTurnSend,
    getDetachedSpeechTransaction,
    onTranscriptionId: recordSpeechTranscriptionId,
    onEdit: noteComposerEdit,
    onHeard: noteHeardSpeech,
  });

  useEffect(() => clearPendingSpeechFinal, [clearPendingSpeechFinal]);

  return {
    handleSpeechSelectionTarget,
    clearSpeechSelectionTarget,
    handleCancelTranscription,
    voiceProps: {
      onTranscript: handleVoiceTranscript,
      onInterimTranscript: handleInterimTranscript,
      onListeningStart: handleListeningStart,
      onListeningStop: handleListeningStop,
      onPendingSpeechChange: handlePendingSpeechChange,
      onTranscriptionSettled: handleTranscriptionSettled,
      disabled,
      getTranscriptionContext,
    },
  };
}
