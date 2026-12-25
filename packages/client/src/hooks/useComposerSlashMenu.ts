import {
  getCanonicalInvocationToken,
  getInvocationCompletionQuery,
  type SlashCommand,
} from "@yep-anywhere/shared";
import { type KeyboardEvent, type RefObject, useCallback } from "react";
import { longestCommonPrefix } from "../lib/bangCommands";
import type { SlashCommandArgumentCompletionMatch } from "../lib/slashCommands";
import type { useComposerDraftEdits } from "./useComposerDraftEdits";
import type { useComposerSlashCompletion } from "./useComposerSlashCompletion";

/**
 * What the message box does with its command completion state: running or
 * inserting a chosen command, inserting an argument value, and the menu's
 * keys while it is open.
 */
export function useComposerSlashMenu({
  text,
  setText,
  textareaRef,
  noteComposerEdit,
  noteDraftTextChange,
  onCustomCommand,
  completion,
}: {
  text: string;
  setText: (value: string) => void;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  noteComposerEdit: (nextText: string) => void;
  noteDraftTextChange: ReturnType<
    typeof useComposerDraftEdits
  >["noteDraftTextChange"];
  onCustomCommand: ((command: string) => boolean) | undefined;
  completion: ReturnType<typeof useComposerSlashCompletion>;
}) {
  const {
    composerCursor,
    setComposerCursor,
    invocationQuery,
    slashQueryKey,
    matchingSlashCommands,
    matchingSlashArgumentCompletions,
    hasExactSlashCommand,
    slashSuggestionCount,
    showSlashSuggestions,
    selectedSlashIndex,
    setSelectedSlashIndex,
    setDismissedSlashQuery,
  } = completion;

  // Handle slash command selection - run active client commands or insert text.
  const handleSlashCommand = useCallback(
    (command: SlashCommand, completionPrefix?: string) => {
      const canonicalToken =
        completionPrefix ?? getCanonicalInvocationToken(command);
      const activeQuery = getInvocationCompletionQuery(text, composerCursor);
      // A root token typed in front of existing text takes that text as its
      // argument, so selection inserts the command instead of running it
      // bare and discarding the draft.
      const textFollowsToken =
        activeQuery !== null && text.slice(activeQuery.end).trim() !== "";
      if (
        completionPrefix === undefined &&
        command.invocation?.kind === "emulated" &&
        !textFollowsToken &&
        onCustomCommand?.(command.name)
      ) {
        return;
      }

      let editStart: number;
      let editEnd: number;
      let nextText: string;
      let nextCursor: number;
      if (activeQuery) {
        const suffix =
          completionPrefix !== undefined ||
          /\s/.test(text[activeQuery.end] ?? "")
            ? ""
            : " ";
        const replacement = `${canonicalToken}${suffix}`;
        editStart = activeQuery.start;
        editEnd = activeQuery.end;
        nextText =
          text.slice(0, activeQuery.start) +
          replacement +
          text.slice(activeQuery.end);
        nextCursor = activeQuery.start + replacement.length;
      } else {
        const trimmed = text.trimEnd();
        const separator = trimmed ? " " : "";
        const replacement = `${separator}${canonicalToken} `;
        editStart = trimmed.length;
        editEnd = text.length;
        nextText = `${trimmed}${replacement}`;
        nextCursor = nextText.length;
      }
      noteDraftTextChange(text, nextText, {
        start: editStart,
        end: editEnd,
        inputType: "insertText",
      });
      noteComposerEdit(nextText);
      setText(nextText);
      setComposerCursor(nextCursor);
      setDismissedSlashQuery(null);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(nextCursor, nextCursor);
      });
    },
    [
      composerCursor,
      text,
      setText,
      onCustomCommand,
      noteComposerEdit,
      noteDraftTextChange,
      setComposerCursor,
      setDismissedSlashQuery,
      textareaRef,
    ],
  );

  const handleSlashArgumentCompletion = useCallback(
    (match: SlashCommandArgumentCompletionMatch) => {
      const separator =
        match.start > 0 && !/\s/.test(text[match.start - 1] ?? "") ? " " : "";
      const replacement = `${separator}${match.completion.value.trim()} `;
      const nextText =
        text.slice(0, match.start) + replacement + text.slice(match.end);
      const nextCursor = match.start + replacement.length;
      noteDraftTextChange(text, nextText, {
        start: match.start,
        end: match.end,
        inputType: "insertText",
      });
      noteComposerEdit(nextText);
      setText(nextText);
      setComposerCursor(nextCursor);
      setDismissedSlashQuery(null);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(nextCursor, nextCursor);
      });
    },
    [
      noteComposerEdit,
      noteDraftTextChange,
      setComposerCursor,
      setDismissedSlashQuery,
      setText,
      text,
      textareaRef,
    ],
  );

  const extendToCommonSkillPrefix = () => {
    const prefix = longestCommonPrefix(
      matchingSlashCommands.map(getCanonicalInvocationToken),
    );
    if (
      prefix &&
      invocationQuery &&
      prefix.length > invocationQuery.query.length + 1
    ) {
      handleSlashCommand(matchingSlashCommands[0]!, prefix);
    }
  };

  const acceptSelectedSuggestion = () => {
    const command = matchingSlashCommands[selectedSlashIndex];
    if (command) {
      handleSlashCommand(command);
    } else {
      const match =
        matchingSlashArgumentCompletions[
          selectedSlashIndex - matchingSlashCommands.length
        ];
      if (match) handleSlashArgumentCompletion(match);
    }
  };

  const handleSlashMenuKeyDown = (e: KeyboardEvent): boolean => {
    if (!showSlashSuggestions) return false;
    if (
      e.key === " " &&
      e.shiftKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      matchingSlashCommands[0]
    ) {
      e.preventDefault();
      handleSlashCommand(matchingSlashCommands[0]);
      return true;
    }
    const plain = !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
    if (
      e.key === "Tab" &&
      plain &&
      matchingSlashCommands.length > 1 &&
      matchingSlashCommands.some(
        (command) => command.invocation?.kind === "skill",
      )
    ) {
      e.preventDefault();
      extendToCommonSkillPrefix();
      return true;
    }
    if (e.key === "Escape") {
      e.preventDefault();
      setDismissedSlashQuery(slashQueryKey);
      return true;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedSlashIndex((current) => {
        const delta = e.key === "ArrowDown" ? 1 : -1;
        return (current + delta + slashSuggestionCount) % slashSuggestionCount;
      });
      return true;
    }
    if (
      plain &&
      (e.key === "Tab" || (e.key === "Enter" && !hasExactSlashCommand))
    ) {
      e.preventDefault();
      acceptSelectedSuggestion();
      return true;
    }
    return false;
  };

  return {
    handleSlashCommand,
    handleSlashArgumentCompletion,
    handleSlashMenuKeyDown,
  };
}
