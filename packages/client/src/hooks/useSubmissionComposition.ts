import type {
  UserMessageDeliveryIntent,
  UserMessageSpeechMetadata,
} from "@yep-anywhere/shared";
import { useCallback, useRef } from "react";
import { createClientSpeechTurnId } from "../lib/speechTargets";
import type { MessageSubmissionMetadata } from "../types/messageSubmission";
import type { SubmissionCompositionSnapshot } from "./useComposerDelivery";

/**
 * How the message box's current draft came to be: when typing started and
 * last changed it, and which dictation turn and transcriptions fed it. Held
 * in refs, so noting a keystroke never renders.
 */
export function useSubmissionComposition(speechTurnIdRef: {
  current: string | null;
}) {
  const typingStartedAtRef = useRef<string | null>(null);
  const lastEditedAtRef = useRef<string | null>(null);
  const speechTranscriptionIdsRef = useRef<string[]>([]);

  const noteComposerEdit = useCallback((nextText: string) => {
    if (!nextText.trim()) {
      typingStartedAtRef.current = null;
      lastEditedAtRef.current = null;
      return;
    }

    const now = new Date().toISOString();
    if (!typingStartedAtRef.current) {
      typingStartedAtRef.current = now;
    }
    lastEditedAtRef.current = now;
  }, []);

  const resetCompositionMetadata = useCallback(() => {
    typingStartedAtRef.current = null;
    lastEditedAtRef.current = null;
    speechTurnIdRef.current = null;
    speechTranscriptionIdsRef.current = [];
  }, [speechTurnIdRef]);

  const ensureSpeechTurnId = useCallback(() => {
    if (!speechTurnIdRef.current) {
      speechTurnIdRef.current = createClientSpeechTurnId();
    }
    return speechTurnIdRef.current;
  }, [speechTurnIdRef]);

  const recordSpeechTranscriptionId = useCallback((id: string) => {
    speechTranscriptionIdsRef.current = [
      ...speechTranscriptionIdsRef.current,
      id,
    ];
  }, []);

  return {
    typingStartedAtRef,
    lastEditedAtRef,
    speechTurnIdRef,
    speechTranscriptionIdsRef,
    noteComposerEdit,
    resetCompositionMetadata,
    ensureSpeechTurnId,
    recordSpeechTranscriptionId,
  };
}

/**
 * Builds the metadata one delivery carries, from the live composition or,
 * for a draft set aside until speech settled, from its snapshot.
 */
export function useSubmissionMetadataBuilder(
  {
    typingStartedAtRef,
    lastEditedAtRef,
    speechTurnIdRef,
    speechTranscriptionIdsRef,
  }: Pick<
    ReturnType<typeof useSubmissionComposition>,
    | "typingStartedAtRef"
    | "lastEditedAtRef"
    | "speechTurnIdRef"
    | "speechTranscriptionIdsRef"
  >,
  {
    patienceSeconds,
    steerNowEnabled,
    supportsSteerNow,
  }: {
    patienceSeconds: number;
    steerNowEnabled: boolean;
    supportsSteerNow: boolean;
  },
) {
  return useCallback(
    (
      deliveryIntent: UserMessageDeliveryIntent,
      snapshot?: SubmissionCompositionSnapshot,
    ): MessageSubmissionMetadata => {
      const submittedAt = new Date().toISOString();
      const typingStartedAt =
        snapshot?.typingStartedAt ?? typingStartedAtRef.current ?? submittedAt;
      const lastEditedAt =
        snapshot?.lastEditedAt ?? lastEditedAtRef.current ?? typingStartedAt;
      const speechTurnId = snapshot?.speechTurnId ?? speechTurnIdRef.current;
      const speechTranscriptionIds =
        snapshot?.speechTranscriptionIds ?? speechTranscriptionIdsRef.current;
      const speech: UserMessageSpeechMetadata | undefined =
        speechTurnId || speechTranscriptionIds.length > 0
          ? {
              clientTurnId: speechTurnId ?? undefined,
              transcriptionIds:
                speechTranscriptionIds.length > 0
                  ? [...speechTranscriptionIds]
                  : undefined,
            }
          : undefined;
      return {
        deliveryIntent,
        ...(deliveryIntent === "patient" ? { patienceSeconds } : {}),
        ...(deliveryIntent === "steer" && supportsSteerNow && steerNowEnabled
          ? { steerNow: true }
          : {}),
        composition: {
          typingStartedAt,
          typingEndedAt: submittedAt,
          lastEditedAt,
          submittedAt,
        },
        ...(speech ? { speech } : {}),
      };
    },
    [
      lastEditedAtRef,
      patienceSeconds,
      speechTranscriptionIdsRef,
      speechTurnIdRef,
      steerNowEnabled,
      supportsSteerNow,
      typingStartedAtRef,
    ],
  );
}
