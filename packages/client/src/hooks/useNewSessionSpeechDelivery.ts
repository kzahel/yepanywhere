import { type RefObject, useCallback, useRef } from "react";
import type { VoiceInputButtonRef } from "../components/VoiceInputButton";
import type {
  NewSessionStartHandler,
  PendingNewSessionSpeechDeliveryIntent,
} from "../lib/newSessionStart";
import { hasComposerDraftContent } from "../lib/sessionComposerSubmission";
import { getSpeechVisibleDraftText } from "../lib/speechRecognition";
import type { useComposerDraftAttachments } from "./useComposerDraftAttachments";
import type { ComposerSpeechState } from "./useComposerSpeechState";
import type { useDraftPersistence } from "./useDraftPersistence";

interface PendingNewSessionSpeechDelivery {
  kind: PendingNewSessionSpeechDeliveryIntent;
  visibleTextSnapshot: string;
}

/**
 * Holds a Start or Queue pressed while speech is still being captured or
 * transcribed, so it can run once the text settles.
 */
export function useNewSessionSpeechDelivery({
  draftControls,
  speechState: {
    interimTranscriptRef,
    pendingSpeechFinalRef,
    speechInsertionRangeRef,
    speechPendingRef,
  },
  voiceButtonRef,
}: {
  draftControls: ReturnType<typeof useDraftPersistence>[2];
  speechState: ComposerSpeechState;
  voiceButtonRef: RefObject<VoiceInputButtonRef | null>;
}) {
  const pendingSpeechDeliveryRef =
    useRef<PendingNewSessionSpeechDelivery | null>(null);
  const pendingSpeechDeliverySettledRef = useRef(false);
  const dispatchingSettledSpeechDeliveryRef = useRef(false);
  const deferSpeechDelivery = useCallback(
    (intent: PendingNewSessionSpeechDeliveryIntent) => {
      if (dispatchingSettledSpeechDeliveryRef.current) return false;
      const voice = voiceButtonRef.current;
      const speechWorkPending =
        voice?.isListening === true ||
        speechPendingRef.current !== null ||
        pendingSpeechFinalRef.current !== null;
      if (!speechWorkPending) {
        pendingSpeechDeliveryRef.current = null;
        pendingSpeechDeliverySettledRef.current = false;
        return false;
      }
      pendingSpeechDeliveryRef.current = {
        kind: intent,
        visibleTextSnapshot: getSpeechVisibleDraftText(
          draftControls.getDraft(),
          interimTranscriptRef.current,
          speechInsertionRangeRef.current,
        ),
      };
      pendingSpeechDeliverySettledRef.current = false;
      if (voice?.isListening) voice.stopAndFinalize();
      return true;
    },
    [
      draftControls,
      interimTranscriptRef,
      pendingSpeechFinalRef,
      speechInsertionRangeRef,
      speechPendingRef,
      voiceButtonRef,
    ],
  );
  return {
    pendingSpeechDeliveryRef,
    pendingSpeechDeliverySettledRef,
    dispatchingSettledSpeechDeliveryRef,
    deferSpeechDelivery,
  };
}

/** Runs the held delivery, and a spoken send, through the form's own actions. */
export function useNewSessionSpeechDispatch({
  delivery: {
    pendingSpeechDeliveryRef,
    pendingSpeechDeliverySettledRef,
    dispatchingSettledSpeechDeliveryRef,
  },
  attachmentsRef,
  pendingUploadsRef,
  composerMuted,
  handleQueueProjectSession,
  handleStartSession,
  isStarting,
  speechState: { pendingSpeechFinalRef, speechPendingRef },
  voiceButtonRef,
}: {
  delivery: ReturnType<typeof useNewSessionSpeechDelivery>;
  attachmentsRef: ReturnType<
    typeof useComposerDraftAttachments
  >["attachmentsRef"];
  pendingUploadsRef: ReturnType<
    typeof useComposerDraftAttachments
  >["pendingUploadsRef"];
  composerMuted: boolean;
  handleQueueProjectSession: (messageOverride?: unknown) => Promise<unknown>;
  handleStartSession: NewSessionStartHandler;
  isStarting: boolean;
  speechState: ComposerSpeechState;
  voiceButtonRef: RefObject<VoiceInputButtonRef | null>;
}) {
  const runPendingSpeechDeliveryRef = useRef<() => void>(() => {});
  runPendingSpeechDeliveryRef.current = () => {
    if (
      speechPendingRef.current !== null ||
      pendingSpeechFinalRef.current !== null
    ) {
      return;
    }
    if (!pendingSpeechDeliverySettledRef.current) return;
    const pending = pendingSpeechDeliveryRef.current;
    if (!pending) return;
    pendingSpeechDeliveryRef.current = null;
    pendingSpeechDeliverySettledRef.current = false;
    dispatchingSettledSpeechDeliveryRef.current = true;
    try {
      if (pending.kind === "project-queue") {
        void handleQueueProjectSession(pending.visibleTextSnapshot);
        return;
      }
      void handleStartSession(
        pending.visibleTextSnapshot,
        false,
        false,
        pending.kind === "background",
      );
    } finally {
      dispatchingSettledSpeechDeliveryRef.current = false;
    }
  };

  const maybeRunPendingSpeechDelivery = useCallback(() => {
    runPendingSpeechDeliveryRef.current();
  }, []);

  const handleSmartTurnSend = useCallback(
    (text: string) => {
      // A deliberate background/Queue action already owns delivery.
      // Let finalization settle it instead of starting a second,
      // foreground submission from the transcription's spoken command.
      if (
        pendingSpeechDeliveryRef.current?.kind === "background" ||
        pendingSpeechDeliveryRef.current?.kind === "project-queue"
      )
        return false;
      // As in the session composer, a send that cannot start is not
      // accepted, and only an accepted send arms follow-up listening.
      // A muted launch composer starts without a draft of its own.
      if (
        (!hasComposerDraftContent(
          text,
          attachmentsRef.current.length + pendingUploadsRef.current.size,
        ) &&
          !composerMuted) ||
        isStarting
      )
        return false;
      void handleStartSession(text, true);
      voiceButtonRef.current?.continueAfterSpeechSend();
      return true;
    },
    [
      attachmentsRef,
      composerMuted,
      handleStartSession,
      isStarting,
      pendingSpeechDeliveryRef,
      pendingUploadsRef,
      voiceButtonRef,
    ],
  );
  // The draft never leaves the field here (plan 178 D3), so a failed or
  // cancelled cycle only drops the pending delivery.
  const dropPendingSpeechDelivery = useCallback(() => {
    pendingSpeechDeliveryRef.current = null;
    pendingSpeechDeliverySettledRef.current = false;
  }, [pendingSpeechDeliveryRef, pendingSpeechDeliverySettledRef]);
  return {
    maybeRunPendingSpeechDelivery,
    handleSmartTurnSend,
    dropPendingSpeechDelivery,
  };
}
