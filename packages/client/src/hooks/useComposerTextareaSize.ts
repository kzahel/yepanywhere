import { type RefObject, useLayoutEffect } from "react";
import { resizeComposerTextarea } from "../lib/composerTextarea";

/** Fits the message box's textarea to its text and the viewport. */
export function useComposerTextareaSize({
  textareaRef,
  text,
  collapsed,
  fullPane,
  revealCollapsedTextareaCursor,
}: {
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  text: string;
  collapsed: boolean | undefined;
  fullPane: boolean;
  revealCollapsedTextareaCursor: () => void;
}) {
  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    void text;

    resizeComposerTextarea(textarea, collapsed, fullPane);

    if (collapsed) {
      revealCollapsedTextareaCursor();
      return;
    }

    const handleViewportResize = () => {
      resizeComposerTextarea(textarea, false, fullPane);
    };
    window.addEventListener("resize", handleViewportResize);
    window.visualViewport?.addEventListener("resize", handleViewportResize);
    return () => {
      window.removeEventListener("resize", handleViewportResize);
      window.visualViewport?.removeEventListener(
        "resize",
        handleViewportResize,
      );
    };
  }, [collapsed, fullPane, revealCollapsedTextareaCursor, text, textareaRef]);
}
