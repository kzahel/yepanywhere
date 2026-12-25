import {
  type RefObject,
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { resizeComposerTextarea } from "../lib/composerTextarea";

/**
 * The New Session composer's height: grown to its text in the page, or the
 * full-pane editor, which widens once when its text overflows
 * (topics/composer-full-pane-editing.md).
 */
export function useNewSessionFullPane({
  canExpand,
  message,
  textareaRef,
}: {
  canExpand: boolean;
  message: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  const [fullPane, setFullPane] = useState(false);
  const [fullPaneWide, setFullPaneWide] = useState(false);
  const [fullPaneBaseWidth, setFullPaneBaseWidth] = useState<number | null>(
    null,
  );
  const mainStackRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    void message;
    if (!fullPane) {
      resizeComposerTextarea(textarea, true);
      return;
    }

    const resize = () => {
      const { overflowed } = resizeComposerTextarea(textarea, false, true);
      if (overflowed && !fullPaneWide) setFullPaneWide(true);
    };
    resize();
    window.addEventListener("resize", resize);
    window.visualViewport?.addEventListener("resize", resize);
    return () => {
      window.removeEventListener("resize", resize);
      window.visualViewport?.removeEventListener("resize", resize);
    };
  }, [fullPane, fullPaneWide, message, textareaRef]);

  const toggleFullPane = useCallback(() => {
    if (!canExpand) return;
    if (!fullPane) {
      const baseWidth = mainStackRef.current?.getBoundingClientRect().width;
      setFullPaneBaseWidth(baseWidth && baseWidth > 0 ? baseWidth : null);
      setFullPaneWide(false);
    }
    setFullPane((current) => !current);
  }, [canExpand, fullPane]);

  return {
    fullPane,
    fullPaneWide,
    fullPaneBaseWidth,
    mainStackRef,
    toggleFullPane,
  };
}
