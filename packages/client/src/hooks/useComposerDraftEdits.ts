import {
  type FormEvent,
  type RefObject,
  useCallback,
  useMemo,
  useRef,
} from "react";
import {
  type DraftTextChangeMetadata,
  type DraftTextEdit,
  getDraftTextChangeMetadata,
} from "../lib/commentAnchors";
import {
  getInsertedTextForEdit,
  replaceTextareaRangeUndoably,
} from "../lib/composerTextarea";
import type { useComposerSpeechState } from "./useComposerSpeechState";
import type { DraftControls } from "./useDraftPersistence";

interface PendingDraftInputEdit {
  start: number;
  end: number;
  inputType?: string;
}

/**
 * Edits to the message box's draft: what each one changed, kept for the
 * parent's quote anchors, and replacing a range through the textarea so the
 * browser's undo still works. Also builds the controls the parent receives.
 */
export function useComposerDraftEdits({
  controls,
  setText,
  textareaRef,
  noteComposerEdit,
  noteSpeechDraftReplacement,
  setComposerCursor,
  releaseDismissedSlashQuery,
}: {
  controls: DraftControls;
  setText: (value: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  noteComposerEdit: (nextText: string) => void;
  noteSpeechDraftReplacement: ReturnType<
    typeof useComposerSpeechState
  >["noteSpeechDraftReplacement"];
  setComposerCursor: (cursor: number) => void;
  releaseDismissedSlashQuery: (nextText: string, nextCursor: number) => void;
}) {
  const pendingDraftInputRef = useRef<PendingDraftInputEdit | null>(null);
  const draftTextChangeMetadataRef = useRef<DraftTextChangeMetadata | null>(
    null,
  );

  const noteDraftTextChange = useCallback(
    (
      previousText: string,
      nextText: string,
      edit?: Omit<DraftTextEdit, "insertedText"> & { insertedText?: string },
    ) => {
      const insertedText =
        edit?.insertedText ??
        (edit
          ? getInsertedTextForEdit(previousText, nextText, edit.start, edit.end)
          : "");
      draftTextChangeMetadataRef.current = getDraftTextChangeMetadata(
        previousText,
        nextText,
        edit ? { ...edit, insertedText } : undefined,
      );
    },
    [],
  );

  const replaceDraftRangeUndoably = useCallback(
    (start: number, end: number, replacement: string): string | null => {
      const textarea = textareaRef.current;
      if (!textarea) return null;

      const previousText = controls.getDraft();
      const replacementStart = Math.max(
        0,
        Math.min(start, previousText.length),
      );
      const replacementEnd = Math.max(
        replacementStart,
        Math.min(end, previousText.length),
      );
      const nextText = `${previousText.slice(0, replacementStart)}${replacement}${previousText.slice(replacementEnd)}`;
      if (nextText === previousText) return nextText;

      noteDraftTextChange(previousText, nextText, {
        start: replacementStart,
        end: replacementEnd,
        insertedText: replacement,
        inputType: replacement ? "insertText" : "deleteContent",
      });
      replaceTextareaRangeUndoably(
        textarea,
        replacementStart,
        replacementEnd,
        replacement,
      );
      if (textarea.value !== nextText) {
        textarea.value = nextText;
      }

      noteSpeechDraftReplacement(
        previousText,
        nextText,
        replacementStart,
        replacementEnd,
        replacement.length,
      );
      noteComposerEdit(nextText);
      setText(nextText);
      setComposerCursor(nextText.length);
      releaseDismissedSlashQuery(nextText, nextText.length);
      return nextText;
    },
    [
      controls,
      noteComposerEdit,
      noteDraftTextChange,
      noteSpeechDraftReplacement,
      releaseDismissedSlashQuery,
      setComposerCursor,
      setText,
      textareaRef,
    ],
  );

  const draftControls = useMemo<DraftControls>(
    () => ({
      ...controls,
      focus: (options) => textareaRef.current?.focus(options),
      isFocused: () =>
        textareaRef.current !== null &&
        document.activeElement === textareaRef.current,
      getSelectionRange: () =>
        textareaRef.current && {
          start: textareaRef.current.selectionStart,
          end: textareaRef.current.selectionEnd,
        },
      setSelectionRange: (start, end) =>
        textareaRef.current?.setSelectionRange(start, end),
      replaceDraftRangeUndoably,
    }),
    [controls, replaceDraftRangeUndoably, textareaRef],
  );

  // The textarea's selection before the browser applies an input; the change
  // that follows reports it as the edited range.
  const noteBeforeInput = (event: FormEvent<HTMLTextAreaElement>) => {
    const nativeEvent = event.nativeEvent as InputEvent;
    pendingDraftInputRef.current = {
      start: event.currentTarget.selectionStart,
      end: event.currentTarget.selectionEnd,
      inputType: nativeEvent.inputType,
    };
  };
  const noteInputTextChange = (previousText: string, nextText: string) => {
    const pendingInput = pendingDraftInputRef.current;
    pendingDraftInputRef.current = null;
    noteDraftTextChange(
      previousText,
      nextText,
      pendingInput
        ? {
            ...pendingInput,
            insertedText: getInsertedTextForEdit(
              previousText,
              nextText,
              pendingInput.start,
              pendingInput.end,
            ),
          }
        : undefined,
    );
  };

  return {
    draftTextChangeMetadataRef,
    noteDraftTextChange,
    replaceDraftRangeUndoably,
    draftControls,
    noteBeforeInput,
    noteInputTextChange,
  };
}
