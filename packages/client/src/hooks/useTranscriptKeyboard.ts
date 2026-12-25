import { type RefObject, useCallback, useEffect } from "react";
import { flushSync } from "react-dom";
import {
  getSessionIsearchShortcutScope,
  isCtrlKeyShortcut,
} from "../components/composerSearchShortcuts";
import { SESSION_ISEARCH_OPEN_EVENT } from "../lib/sessionIsearchGuide";
import {
  getAdjacentHiddenUserTurnTarget,
  getUserTurnNavigationDirection,
} from "../lib/userTurnNavigation";
import {
  FOLLOW_CATCH_UP_DELAYS_MS,
  type TranscriptFollow,
} from "./useTranscriptFollow";
import type { ScrollToRenderId } from "./useTranscriptRenderTargets";
import type { TranscriptRenderWindow } from "./useTranscriptRenderWindow";
import type {
  TranscriptSearch,
  TranscriptSearchJumps,
} from "./useTranscriptSearchJumps";

/** Ctrl+End, and Ctrl+. for keyboards without an End key. */
function isFollowCurrentShortcut(event: KeyboardEvent): boolean {
  return (
    event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    !event.shiftKey &&
    (event.key === "End" ||
      event.code === "End" ||
      event.key === "." ||
      event.code === "Period")
  );
}

/**
 * The transcript's window-level keys: return to the tail, step between user
 * turns, toggle thinking, and drive in-session search. Search keys apply only
 * while search is open, so the order of the checks is their priority.
 */
export function useTranscriptKeyboard({
  clearHistorySearchWindow,
  containerRef,
  follow,
  inert,
  loadOlderOnDemandRef,
  scheduleSettledScrollState,
  scrollToRenderId,
  search,
  searchJumps,
  toggleThinkingItemsVisible,
  transcriptRenderWindow,
}: {
  clearHistorySearchWindow: () => void;
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
  inert: boolean;
  loadOlderOnDemandRef: RefObject<() => void>;
  scheduleSettledScrollState: () => void;
  scrollToRenderId: ScrollToRenderId;
  search: TranscriptSearch;
  searchJumps: TranscriptSearchJumps;
  toggleThinkingItemsVisible: () => void;
  transcriptRenderWindow: Pick<
    TranscriptRenderWindow<unknown>,
    "getRenderIdTop"
  >;
}) {
  const {
    forceScrollToCurrent,
    reportFollowingBottom,
    setNewOutputBelowVisible,
  } = follow;
  const {
    active: searchActive,
    cancelSearchTargetPreparation,
    closeSearch,
    getCommittedSearchTargetId,
    getNavigatorAnchors,
    getSelectedSearchAnchorId,
    getSelectedSearchTargetId,
    handleSearchArrowKey,
    moveSearchSelection,
    openSearch,
    prepareSearchTarget,
    scope: searchScope,
    stopSearchArrowRepeat,
  } = search;
  const {
    clearSearchMatchHighlight,
    closeSearchAtMatch,
    commitSearchJump,
    startSearch,
  } = searchJumps;
  const scrollToCurrent = useCallback(() => {
    clearSearchMatchHighlight();
    setNewOutputBelowVisible(false);
    cancelSearchTargetPreparation();
    clearHistorySearchWindow();
    forceScrollToCurrent(FOLLOW_CATCH_UP_DELAYS_MS, {
      allowThinkingDeltas: true,
    });
  }, [
    cancelSearchTargetPreparation,
    clearSearchMatchHighlight,
    clearHistorySearchWindow,
    forceScrollToCurrent,
    setNewOutputBelowVisible,
  ]);

  const navigateToAdjacentHiddenUserTurn = useCallback(
    (direction: "previous" | "next", requestOlderWhenMissing = true) => {
      const messageList = containerRef.current;
      const scrollContainer = messageList?.parentElement;
      if (!messageList || !scrollContainer) return;
      const targetId = getAdjacentHiddenUserTurnTarget(
        getNavigatorAnchors(),
        messageList,
        scrollContainer,
        direction,
        transcriptRenderWindow.getRenderIdTop,
      );
      if (!targetId) {
        if (direction === "previous" && requestOlderWhenMissing) {
          loadOlderOnDemandRef.current();
        }
        return;
      }
      reportFollowingBottom(false);
      scrollToRenderId(targetId, "auto", "start", true);
      scheduleSettledScrollState();
    },
    [
      getNavigatorAnchors,
      reportFollowingBottom,
      scheduleSettledScrollState,
      scrollToRenderId,
      transcriptRenderWindow.getRenderIdTop,
      loadOlderOnDemandRef,
      containerRef,
    ],
  );

  useEffect(() => {
    if (inert) {
      stopSearchArrowRepeat();
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) {
        return;
      }
      if (isFollowCurrentShortcut(event)) {
        event.preventDefault();
        event.stopPropagation();
        scrollToCurrent();
        return;
      }
      const turnNavigationDirection = searchActive
        ? null
        : getUserTurnNavigationDirection(event);
      if (turnNavigationDirection) {
        event.preventDefault();
        event.stopPropagation();
        navigateToAdjacentHiddenUserTurn(
          turnNavigationDirection,
          !event.repeat,
        );
        return;
      }
      if (isCtrlKeyShortcut(event, "o", "KeyO")) {
        event.preventDefault();
        event.stopPropagation();
        toggleThinkingItemsVisible();
        return;
      }
      const requestedScope = getSessionIsearchShortcutScope(event);
      if (requestedScope) {
        event.preventDefault();
        event.stopPropagation();
        if (searchActive && searchScope === requestedScope) {
          moveSearchSelection("previous");
        } else {
          startSearch(requestedScope);
        }
        return;
      }
      if (!searchActive) {
        return;
      }
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        const direction = event.key === "ArrowUp" ? "previous" : "next";
        handleSearchArrowKey(direction, event.repeat);
        return;
      }
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        stopSearchArrowRepeat();
        const committedTargetId = getCommittedSearchTargetId();
        if (committedTargetId) closeSearchAtMatch(committedTargetId);
        else closeSearch(true);
        return;
      }
      if (event.key === "Enter") {
        event.preventDefault();
        event.stopPropagation();
        const selectedAnchorId = getSelectedSearchAnchorId();
        const selectedTargetId = getSelectedSearchTargetId();
        stopSearchArrowRepeat();
        if (selectedAnchorId && selectedTargetId) {
          // Same jump as clicking the highlighted match; then close while
          // pinning that row so unhiding non-matches cannot move it.
          const preparedTarget = prepareSearchTarget(selectedAnchorId);
          if (preparedTarget instanceof Promise) {
            void preparedTarget.then((hydratedTargetId) => {
              if (!hydratedTargetId) return;
              requestAnimationFrame(() => commitSearchJump(hydratedTargetId));
            });
          } else if (preparedTarget !== null) {
            commitSearchJump(preparedTarget);
          }
        } else {
          closeSearch(false);
        }
      }
    };
    const handleKeyUp = (event: KeyboardEvent) => {
      if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        stopSearchArrowRepeat();
      }
    };
    // A plain click on the framed match row accepts it, as Enter does.
    // Controls and links inside the row keep their own actions, and a
    // click that ends a text selection is not an acceptance.
    const handleMatchRowClick = (event: MouseEvent) => {
      if (!searchActive || event.button !== 0 || event.defaultPrevented) return;
      const target = event.target as Element | null;
      const row = target?.closest<HTMLElement>('[data-search-match="true"]');
      if (!row || !containerRef.current?.contains(row)) return;
      if (target?.closest("a, button, input, select, textarea, summary"))
        return;
      if (!window.getSelection()?.isCollapsed) return;
      const selectedAnchorId = getSelectedSearchAnchorId();
      const selectedTargetId = getSelectedSearchTargetId();
      if (!selectedAnchorId || !selectedTargetId) return;
      event.preventDefault();
      stopSearchArrowRepeat();
      closeSearchAtMatch(selectedTargetId);
    };
    // The toolbar's search button: open in the last-used scope, or return
    // focus to the open search. The synchronous commit mounts the input
    // inside the tap, which is what lets a touch keyboard open.
    const handleOpenRequest = () => {
      if (searchActive) {
        openSearch(searchScope);
        return;
      }
      flushSync(() => startSearch(searchScope));
    };
    window.addEventListener("click", handleMatchRowClick);
    window.addEventListener(SESSION_ISEARCH_OPEN_EVENT, handleOpenRequest);

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    return () => {
      window.removeEventListener("click", handleMatchRowClick);
      window.removeEventListener(SESSION_ISEARCH_OPEN_EVENT, handleOpenRequest);
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
    };
  }, [
    closeSearchAtMatch,
    closeSearch,
    commitSearchJump,
    getCommittedSearchTargetId,
    getSelectedSearchAnchorId,
    getSelectedSearchTargetId,
    handleSearchArrowKey,
    moveSearchSelection,
    navigateToAdjacentHiddenUserTurn,
    openSearch,
    prepareSearchTarget,
    scrollToCurrent,
    searchActive,
    searchScope,
    startSearch,
    stopSearchArrowRepeat,
    toggleThinkingItemsVisible,
    inert,
    containerRef,
  ]);

  return { scrollToCurrent };
}
