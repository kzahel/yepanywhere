import { useCallback, useRef } from "react";
import type {
  LastComposerSubmission,
  SentComposerSubmission,
} from "../lib/composerRecall";

/** The composer's last submission and last sent one, for recall and correction. */
export function useComposerSubmissionMemory() {
  const lastComposerSubmissionRef = useRef<LastComposerSubmission | null>(null);
  const lastSentComposerSubmissionRef = useRef<SentComposerSubmission | null>(
    null,
  );

  const rememberSentSubmission = useCallback((text: string, id: string) => {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    const submission: SentComposerSubmission = {
      kind: "sent",
      text: trimmed,
      id,
    };
    lastSentComposerSubmissionRef.current = submission;
    lastComposerSubmissionRef.current = submission;
  }, []);

  return {
    lastComposerSubmissionRef,
    lastSentComposerSubmissionRef,
    rememberSentSubmission,
  };
}
