import { useCallback, useEffect, useRef, useState } from "react";
import { getComposerViewportHeight } from "../lib/composerTextarea";
import { hasCoarsePointer } from "../lib/deviceDetection";
import { MOBILE_KEYBOARD_OPEN_VIEWPORT_RATIO } from "../lib/mobileKeyboardViewport";

/**
 * Whether a touch keyboard is open under the message box, judged from the
 * viewport height while the textarea has focus, and whether the compact
 * keyboard row's "more" panel is open.
 */
export function useComposerMobileKeyboard({
  canSubmit,
}: {
  canSubmit: boolean;
}) {
  const keyboardViewportBaselineRef = useRef<number | null>(null);
  const [textareaFocused, setTextareaFocused] = useState(false);
  const [mobileKeyboardOpen, setMobileKeyboardOpen] = useState(false);
  const [mobileKeyboardMoreOpen, setMobileKeyboardMoreOpen] = useState(false);

  useEffect(() => {
    if (
      !textareaFocused ||
      typeof window.matchMedia !== "function" ||
      !hasCoarsePointer()
    ) {
      keyboardViewportBaselineRef.current = null;
      setMobileKeyboardOpen(false);
      setMobileKeyboardMoreOpen(false);
      return;
    }

    if (keyboardViewportBaselineRef.current === null) {
      keyboardViewportBaselineRef.current = getComposerViewportHeight();
    }

    const updateKeyboardState = () => {
      const viewportHeight = getComposerViewportHeight();
      const previousBaseline = keyboardViewportBaselineRef.current;
      const baseline =
        previousBaseline === null
          ? viewportHeight
          : Math.max(previousBaseline, viewportHeight);
      keyboardViewportBaselineRef.current = baseline;
      const nextKeyboardOpen =
        viewportHeight < baseline * MOBILE_KEYBOARD_OPEN_VIEWPORT_RATIO;
      setMobileKeyboardOpen(nextKeyboardOpen);
      if (!nextKeyboardOpen) {
        setMobileKeyboardMoreOpen(false);
      }
    };

    updateKeyboardState();
    window.addEventListener("resize", updateKeyboardState);
    window.visualViewport?.addEventListener("resize", updateKeyboardState);
    return () => {
      window.removeEventListener("resize", updateKeyboardState);
      window.visualViewport?.removeEventListener("resize", updateKeyboardState);
    };
  }, [textareaFocused]);

  useEffect(() => {
    if (!canSubmit) {
      setMobileKeyboardMoreOpen(false);
    }
  }, [canSubmit]);

  const noteTextareaFocus = useCallback(() => {
    keyboardViewportBaselineRef.current = getComposerViewportHeight();
    setTextareaFocused(true);
  }, []);
  const noteTextareaBlur = useCallback(() => setTextareaFocused(false), []);
  const toggleMobileKeyboardMore = useCallback(
    () => setMobileKeyboardMoreOpen((open) => !open),
    [],
  );

  return {
    showMobileKeyboardCompact: mobileKeyboardOpen && canSubmit,
    mobileKeyboardMoreOpen,
    toggleMobileKeyboardMore,
    noteTextareaFocus,
    noteTextareaBlur,
  };
}
