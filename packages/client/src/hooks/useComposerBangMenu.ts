import { type KeyboardEvent, useEffect, useRef } from "react";
import { applyBangCompletion, longestCommonPrefix } from "../lib/bangCommands";
import {
  type BangCompletionSource,
  type BangMenuItem,
  bangCompletionQueryKey,
  type useComposerBangCompletion,
} from "./useComposerBangCompletion";

/**
 * What the message box does with its `!!` completion state: accepting a menu
 * row, Tab completion, the menu's keys, and Ctrl+↑/↓ through prior bang
 * commands. Call it directly after `useComposerBangCompletion`.
 */
export function useComposerBangMenu({
  text,
  setText,
  getDraft,
  noteComposerEdit,
  composerIsEmpty,
  bangSupport,
  completion,
}: {
  text: string;
  setText: (value: string) => void;
  getDraft: () => string;
  noteComposerEdit: (nextText: string) => void;
  composerIsEmpty: boolean;
  bangSupport:
    | (BangCompletionSource & { history: readonly string[] })
    | undefined;
  completion: ReturnType<typeof useComposerBangCompletion>;
}) {
  const {
    bangQuery,
    bangQueryKey,
    bangMenuItems,
    showBangSuggestions,
    selectedBangIndex,
    setSelectedBangIndex,
    setDismissedBangQueryKey,
    setBangCandidates,
    setBangHistoryCandidates,
  } = completion;
  const bangHistoryIndexRef = useRef(-1);
  const bangRecalledTextRef = useRef<string | null>(null);
  // Any edit that diverges from the last Ctrl+↑ recall resets history cycling.
  useEffect(() => {
    if (bangRecalledTextRef.current !== text) {
      bangHistoryIndexRef.current = -1;
      bangRecalledTextRef.current = null;
    }
  }, [text]);

  // Apply a highlighted/clicked bang menu row. A history row replaces the
  // whole `!!` body (and dismisses the menu, since the body is now a complete
  // prior command); a token candidate keeps the token-replacement behavior.
  const applyBangMenuItem = (item: BangMenuItem) => {
    if (!bangQuery) {
      return;
    }
    if (item.source === "history") {
      const nextText = `!!${item.value}`;
      noteComposerEdit(nextText);
      setText(nextText);
      setDismissedBangQueryKey(bangCompletionQueryKey(nextText));
      return;
    }
    const nextText = applyBangCompletion(text, bangQuery, item.value);
    noteComposerEdit(nextText);
    setText(nextText);
  };

  // Shared Tab-complete action for bang drafts: accept the highlighted row if
  // the menu is open; else fetch immediately. Whole-line history matches never
  // participate in the token longest-common-prefix logic — when the fetch
  // returns any, open the menu (history first) instead of auto-applying;
  // otherwise apply a single token match or extend to the longest common
  // prefix (menu opens on ambiguity). Reused by the Tab key and the
  // mobile-keyboard button, since touch keyboards have no Tab key.
  const performBangTabComplete = (): boolean => {
    if (!bangQuery || !bangSupport) {
      return false;
    }
    if (showBangSuggestions) {
      const item = bangMenuItems[selectedBangIndex];
      if (item) {
        applyBangMenuItem(item);
      }
      return true;
    }
    bangSupport
      .fetchCompletions(bangQuery.token, bangQuery.kind, text.slice(2))
      .then((result) => {
        if (getDraft() !== text) {
          return;
        }
        if (result.history.length > 0) {
          setBangCandidates(result.completions);
          setBangHistoryCandidates(result.history);
          setSelectedBangIndex(0);
          setDismissedBangQueryKey(null);
          return;
        }
        const completions = result.completions;
        const single = completions.length === 1 ? completions[0] : undefined;
        if (single) {
          const nextText = applyBangCompletion(text, bangQuery, single);
          noteComposerEdit(nextText);
          setText(nextText);
          return;
        }
        const prefix = longestCommonPrefix(completions);
        if (prefix.length > bangQuery.token.length) {
          const nextText = text.slice(0, bangQuery.replaceStart) + prefix;
          noteComposerEdit(nextText);
          setText(nextText);
        }
        setBangCandidates(completions);
        setBangHistoryCandidates([]);
        setSelectedBangIndex(0);
        setDismissedBangQueryKey(null);
      })
      .catch(() => {});
    return true;
  };

  // Ctrl+↑/↓: shell-style recall of prior bang commands.
  const handleBangHistoryKeyDown = (e: KeyboardEvent): boolean => {
    if (!e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || !bangSupport) {
      return false;
    }
    if (
      e.key === "ArrowUp" &&
      bangSupport.history.length > 0 &&
      (composerIsEmpty || text.startsWith("!!"))
    ) {
      e.preventDefault();
      const nextIndex = Math.min(
        bangHistoryIndexRef.current + 1,
        bangSupport.history.length - 1,
      );
      bangHistoryIndexRef.current = nextIndex;
      const nextText = `!!${bangSupport.history[nextIndex]}`;
      bangRecalledTextRef.current = nextText;
      noteComposerEdit(nextText);
      setText(nextText);
      return true;
    }
    if (
      e.key === "ArrowDown" &&
      bangHistoryIndexRef.current >= 0 &&
      text.startsWith("!!")
    ) {
      e.preventDefault();
      const nextIndex = bangHistoryIndexRef.current - 1;
      bangHistoryIndexRef.current = nextIndex;
      const nextText =
        nextIndex < 0 ? "" : `!!${bangSupport.history[nextIndex]}`;
      bangRecalledTextRef.current = nextText;
      noteComposerEdit(nextText);
      setText(nextText);
      return true;
    }
    return false;
  };

  const handleBangMenuKeyDown = (e: KeyboardEvent): boolean => {
    // Tab always completes inside a bang draft, shell-style.
    if (e.key === "Tab" && !e.shiftKey && performBangTabComplete()) {
      e.preventDefault();
      return true;
    }

    if (!showBangSuggestions || !bangQuery) return false;
    if (e.key === "Escape") {
      e.preventDefault();
      setDismissedBangQueryKey(bangQueryKey);
      return true;
    }
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !e.ctrlKey) {
      e.preventDefault();
      setSelectedBangIndex((current) => {
        const delta = e.key === "ArrowDown" ? 1 : -1;
        return (current + delta + bangMenuItems.length) % bangMenuItems.length;
      });
      return true;
    }
    if (
      e.key === "Enter" &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      !e.altKey
    ) {
      e.preventDefault();
      const item = bangMenuItems[selectedBangIndex];
      if (item) {
        applyBangMenuItem(item);
      }
      return true;
    }
    return false;
  };

  return {
    applyBangMenuItem,
    performBangTabComplete,
    handleBangHistoryKeyDown,
    handleBangMenuKeyDown,
  };
}
