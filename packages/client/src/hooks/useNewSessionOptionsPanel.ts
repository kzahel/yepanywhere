import {
  type KeyboardEvent,
  type RefObject,
  useCallback,
  useRef,
  useState,
} from "react";
import { hasCoarsePointer } from "../lib/deviceDetection";

/**
 * The message box's new-session target chooser: whether it is open and for
 * which delivery, and the keys it claims from the whole box while open.
 */
export function useNewSessionOptionsPanel(
  textareaRef: RefObject<HTMLTextAreaElement | null>,
) {
  const [newSessionOptionsMode, setNewSessionOptionsMode] = useState<
    "now" | "patient" | null
  >(null);
  const newSessionOptionsFormRef = useRef<HTMLFormElement>(null);

  const openNewSessionOptions = useCallback(
    () => setNewSessionOptionsMode("patient"),
    [],
  );
  const openImmediateNewSessionOptions = useCallback(
    () => setNewSessionOptionsMode("now"),
    [],
  );
  const closeNewSessionOptions = useCallback(() => {
    setNewSessionOptionsMode(null);
    textareaRef.current?.focus();
  }, [textareaRef]);

  // Returns true when the open panel claimed the key.
  const handleNewSessionOptionsKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>): boolean => {
      if (!newSessionOptionsMode || event.nativeEvent.isComposing) return false;
      if (
        event.key === "Escape" &&
        !(
          event.target instanceof Element &&
          event.target.closest(
            '[role="combobox"][aria-expanded="true"], [role="listbox"]',
          )
        )
      ) {
        event.preventDefault();
        event.stopPropagation();
        closeNewSessionOptions();
        return true;
      }
      if (
        event.key === "Enter" &&
        event.target === textareaRef.current &&
        !event.shiftKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !hasCoarsePointer()
      ) {
        event.preventDefault();
        event.stopPropagation();
        newSessionOptionsFormRef.current?.requestSubmit();
        return true;
      }
      return false;
    },
    [newSessionOptionsMode, closeNewSessionOptions, textareaRef],
  );

  return {
    newSessionOptionsMode,
    setNewSessionOptionsMode,
    newSessionOptionsFormRef,
    openNewSessionOptions,
    openImmediateNewSessionOptions,
    closeNewSessionOptions,
    handleNewSessionOptionsKeyDown,
  };
}
