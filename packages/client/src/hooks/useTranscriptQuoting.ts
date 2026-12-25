import { type RefObject, useCallback, useRef, useState } from "react";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";
import type { CommentAnchor } from "../lib/commentAnchors";
import { insertComposerTransferText } from "../lib/sessionComposerSubmission";
import type { DraftControls } from "./useDraftPersistence";

/**
 * Quoting into the session composer: inserting quoted text, the transcript's
 * quote-this-block action (which file viewers also use), and the signal that
 * clears the transcript's quote anchors after a send.
 */
export function useTranscriptQuoting(
  draftControlsRef: RefObject<DraftControls | null>,
) {
  const { t } = useI18n();
  const { showToast } = useToastContext();
  const [quoteClearSignal, setQuoteClearSignal] = useState(0);

  const insertQuotedSelection = useCallback(
    (quotedText: string): string | null => {
      const controls = draftControlsRef.current;
      if (!controls) {
        showToast(t("sessionQuoteComposerUnavailable"), "error");
        return null;
      }
      const finalDraft = insertComposerTransferText(
        controls,
        quotedText.trimEnd(),
        quotedText.endsWith("\n") ? "\n" : "",
      );
      requestAnimationFrame(() => {
        controls.focus?.();
        controls.setSelectionRange?.(finalDraft.length, finalDraft.length);
      });
      return finalDraft;
    },
    [showToast, t, draftControlsRef],
  );

  const clearQuoteAnchors = useCallback(() => {
    setQuoteClearSignal((current) => current + 1);
  }, []);

  const quoteTextBlockRef = useRef<((anchor: CommentAnchor) => void) | null>(
    null,
  );
  const quoteFromTranscript = useCallback((anchor: CommentAnchor) => {
    quoteTextBlockRef.current?.(anchor);
  }, []);

  return {
    quoteClearSignal,
    insertQuotedSelection,
    clearQuoteAnchors,
    quoteTextBlockRef,
    quoteFromTranscript,
  };
}
