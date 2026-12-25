import { type RefObject, useEffect } from "react";
import type { SpeechPendingKind } from "../components/VoiceInputButton";

/** Ctrl+Shift+Space opens the audio memo recorder while the box is visible. */
export function useAudioMemoShortcut({
  onAttachAudioMemo,
  disabled,
  speechPending,
  audioMemoOpen,
  setAudioMemoOpen,
  textareaRef,
}: {
  onAttachAudioMemo: ((file: File) => Promise<void>) | undefined;
  disabled: boolean | undefined;
  speechPending: SpeechPendingKind | null;
  audioMemoOpen: boolean;
  setAudioMemoOpen: (open: boolean) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
}) {
  useEffect(() => {
    if (!onAttachAudioMemo || disabled || speechPending || audioMemoOpen)
      return;
    const startMemo = (event: KeyboardEvent) => {
      if (
        !event.ctrlKey ||
        !event.shiftKey ||
        event.code !== "Space" ||
        event.repeat
      )
        return;
      // Ordinary typing must not force layout for an unrelated shortcut.
      if (!textareaRef.current?.getClientRects().length) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      setAudioMemoOpen(true);
    };
    document.addEventListener("keydown", startMemo, true);
    return () => document.removeEventListener("keydown", startMemo, true);
  }, [
    onAttachAudioMemo,
    disabled,
    speechPending,
    audioMemoOpen,
    setAudioMemoOpen,
    textareaRef,
  ]);
}
