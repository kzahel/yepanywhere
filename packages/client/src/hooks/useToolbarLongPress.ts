import { useRef } from "react";
import type { ToolbarNewSessionQueueLongPress } from "../components/ComposerToolbarProjectQueueButtons";
import type { ToolbarShortcutsControl } from "../components/ComposerToolbarShortcutsHelp";

/** Long-press on the shortcuts help opens its settings. */
export function useShortcutSettingsLongPress(
  shortcutsControl: ToolbarShortcutsControl,
) {
  const shortcutsLongPressTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);

  const openShortcutSettings = () => {
    shortcutsControl.setOpen(true);
    shortcutsControl.setSettingsOpen(true);
  };
  const clearShortcutsLongPress = () => {
    if (shortcutsLongPressTimerRef.current) {
      clearTimeout(shortcutsLongPressTimerRef.current);
      shortcutsLongPressTimerRef.current = null;
    }
  };
  const startShortcutsLongPress = () => {
    clearShortcutsLongPress();
    shortcutsLongPressTimerRef.current = setTimeout(() => {
      shortcutsLongPressTimerRef.current = null;
      openShortcutSettings();
    }, 520);
  };

  return {
    openShortcutSettings,
    startShortcutsLongPress,
    clearShortcutsLongPress,
  };
}

/** Long-press on the new-session queue action opens its options. */
export function useNewSessionQueueLongPress(): ToolbarNewSessionQueueLongPress {
  const newSessionOptionsLongPressTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  // A long-press that opened the options must not also queue on release.
  const suppressNewSessionQueueClickRef = useRef(false);
  const clearNewSessionOptionsLongPress = () => {
    if (newSessionOptionsLongPressTimerRef.current) {
      clearTimeout(newSessionOptionsLongPressTimerRef.current);
      newSessionOptionsLongPressTimerRef.current = null;
    }
  };
  const startNewSessionOptionsLongPress = (open: () => void) => {
    clearNewSessionOptionsLongPress();
    suppressNewSessionQueueClickRef.current = false;
    newSessionOptionsLongPressTimerRef.current = setTimeout(() => {
      newSessionOptionsLongPressTimerRef.current = null;
      suppressNewSessionQueueClickRef.current = true;
      open();
    }, 520);
  };

  return {
    suppressNewSessionQueueClickRef,
    clearNewSessionOptionsLongPress,
    startNewSessionOptionsLongPress,
  };
}
