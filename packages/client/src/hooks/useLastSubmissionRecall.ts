import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";

/**
 * Restoring the last sent or queued text into the box. After a recall the
 * caret goes to the end, and `untouchedRecallRef` holds the recalled text
 * until the user edits or moves in it, so Down can undo the recall.
 */
export function useLastSubmissionRecall({
  text,
  correctionActive,
  textareaRef,
  disabled,
  hasNonTextComposerContent,
  onRecallLastSubmission,
  setInterimTranscript,
}: {
  text: string;
  correctionActive: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  disabled: boolean | undefined;
  hasNonTextComposerContent: boolean;
  onRecallLastSubmission: (() => boolean) | undefined;
  setInterimTranscript: (transcript: string) => void;
}) {
  const untouchedRecallRef = useRef<string | null>(null);
  const positionedRecallVersionRef = useRef(0);
  const [recallVersion, setRecallVersion] = useState(0);
  useLayoutEffect(() => {
    if (!correctionActive) untouchedRecallRef.current = null;
    if (positionedRecallVersionRef.current !== recallVersion) {
      positionedRecallVersionRef.current = recallVersion;
      untouchedRecallRef.current = text;
      textareaRef.current?.setSelectionRange(text.length, text.length);
    }
  }, [text, correctionActive, recallVersion, textareaRef]);

  const recallLastSubmission = useCallback(
    (allowExistingText = false) => {
      if (
        disabled ||
        (!allowExistingText && text.trim()) ||
        hasNonTextComposerContent
      ) {
        return false;
      }
      const recalled = onRecallLastSubmission?.() ?? false;
      if (recalled) {
        setRecallVersion((version) => version + 1);
        setInterimTranscript("");
        textareaRef.current?.focus();
      }
      return recalled;
    },
    [
      disabled,
      hasNonTextComposerContent,
      onRecallLastSubmission,
      setInterimTranscript,
      text,
      textareaRef,
    ],
  );

  return { untouchedRecallRef, recallLastSubmission };
}
