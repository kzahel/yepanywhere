import { type RefObject, useCallback, useEffect, useRef } from "react";
import { flushSync } from "react-dom";
import { findRenderRow } from "../lib/scrollAnchors";
import type { SessionIsearchScope } from "../lib/sessionIsearchGuide";
import type { useMessageListIsearch } from "./useMessageListIsearch";
import {
  type ProgressiveTranscript,
  useCompleteProgressiveReveal,
} from "./useProgressiveTranscript";
import { useSearchMatchHighlight } from "./useSearchMatchHighlight";
import type { TranscriptFollow } from "./useTranscriptFollow";
import type { PreserveTranscriptScroll } from "./useTranscriptHeightPreservation";
import type { ScrollToRenderId } from "./useTranscriptRenderTargets";

export type TranscriptSearch = ReturnType<typeof useMessageListIsearch>;
export type TranscriptSearchJumps = ReturnType<typeof useTranscriptSearchJumps>;

/**
 * Moves the transcript for in-session search: preview a match, accept it, and
 * close search with the accepted row held in place.
 */
export function useTranscriptSearchJumps({
  containerRef,
  follow,
  inert,
  preserveScrollAfterTranscriptHeightChange,
  progressive,
  scheduleSettledScrollState,
  scrollToRenderId,
  search,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
  inert: boolean;
  preserveScrollAfterTranscriptHeightChange: PreserveTranscriptScroll;
  progressive: ProgressiveTranscript;
  scheduleSettledScrollState: () => void;
  scrollToRenderId: ScrollToRenderId;
  search: TranscriptSearch;
}) {
  const { stopFollowingForUserScroll } = follow;
  const {
    closeSearch,
    openSearch,
    prepareSearchTarget,
    searchState: userTurnNavSearchState,
    selectSearchMatch,
  } = search;
  const settleSearchJumpFrameRef = useRef<number | null>(null);
  const beginTurnNavigation = useCallback(() => {
    stopFollowingForUserScroll(containerRef.current?.parentElement);
    scheduleSettledScrollState();
  }, [stopFollowingForUserScroll, scheduleSettledScrollState, containerRef]);

  const {
    beginSearchMatchReveal,
    clearSearchMatchHighlight,
    markSearchMatchLanded,
  } = useSearchMatchHighlight(inert);
  const revealSearchMatch = useCallback(
    (targetId: string, showMotionCue: boolean) => {
      const query = userTurnNavSearchState?.query ?? "";
      const caseSensitive = userTurnNavSearchState?.caseSensitive ?? false;
      const highlightSearchMatch = beginSearchMatchReveal();
      scrollToRenderId(
        targetId,
        "auto",
        "center",
        showMotionCue,
        undefined,
        (found) => {
          const row = findRenderRow(containerRef.current, targetId);
          const scrollport = containerRef.current?.parentElement;
          if (found && row && scrollport)
            highlightSearchMatch(row, scrollport, query, caseSensitive);
        },
      );
    },
    [
      beginSearchMatchReveal,
      scrollToRenderId,
      userTurnNavSearchState,
      containerRef,
    ],
  );

  const jumpToSearchTarget = useCallback(
    (targetId: string, settle = true) => {
      beginTurnNavigation();
      revealSearchMatch(targetId, true);
      if (!settle) {
        return;
      }
      if (settleSearchJumpFrameRef.current !== null) {
        cancelAnimationFrame(settleSearchJumpFrameRef.current);
      }
      settleSearchJumpFrameRef.current = requestAnimationFrame(() => {
        settleSearchJumpFrameRef.current = requestAnimationFrame(() => {
          settleSearchJumpFrameRef.current = null;
          // Recap/activity/synthetic rows often reflow after the first
          // geometry read. Re-center once on settled heights so the rail
          // preview and the landed viewport agree.
          revealSearchMatch(targetId, false);
        });
      });
    },
    [beginTurnNavigation, revealSearchMatch],
  );
  useEffect(
    () => () => {
      if (settleSearchJumpFrameRef.current !== null) {
        cancelAnimationFrame(settleSearchJumpFrameRef.current);
        settleSearchJumpFrameRef.current = null;
      }
    },
    [],
  );

  const completeProgressiveReveal = useCompleteProgressiveReveal(progressive);

  const closeSearchAtMatch = useCallback(
    (targetId: string) => {
      // A search landing at the tail may have re-acquired Follow before a
      // subsequent reader scroll event arrives. Own the anchor before closing
      // search can notify the content ResizeObserver.
      beginTurnNavigation();
      if (settleSearchJumpFrameRef.current !== null) {
        cancelAnimationFrame(settleSearchJumpFrameRef.current);
        settleSearchJumpFrameRef.current = null;
      }
      flushSync(() => {
        completeProgressiveReveal();
        preserveScrollAfterTranscriptHeightChange(
          () => closeSearch(false),
          targetId,
          true,
        );
      });
      markSearchMatchLanded();
    },
    [
      beginTurnNavigation,
      closeSearch,
      completeProgressiveReveal,
      preserveScrollAfterTranscriptHeightChange,
      markSearchMatchLanded,
    ],
  );
  const commitSearchJump = useCallback(
    (targetId: string) => {
      closeSearchAtMatch(targetId);
      jumpToSearchTarget(targetId, false);
    },
    [closeSearchAtMatch, jumpToSearchTarget],
  );

  const startSearch = useCallback(
    (scope: SessionIsearchScope) => {
      clearSearchMatchHighlight();
      beginTurnNavigation();
      openSearch(scope);
    },
    [beginTurnNavigation, clearSearchMatchHighlight, openSearch],
  );

  const handleSearchMatchSelect = useCallback(
    (id: string, targetId: string, close = false) => {
      selectSearchMatch(id, targetId);
      const preparedTarget = prepareSearchTarget(id);
      const jump = close ? commitSearchJump : jumpToSearchTarget;
      if (preparedTarget instanceof Promise) {
        void preparedTarget.then((hydratedTargetId) => {
          if (!hydratedTargetId) return;
          requestAnimationFrame(() => jump(hydratedTargetId));
        });
      } else if (preparedTarget !== null) {
        jump(preparedTarget);
      }
    },
    [
      commitSearchJump,
      jumpToSearchTarget,
      prepareSearchTarget,
      selectSearchMatch,
    ],
  );

  return {
    beginTurnNavigation,
    clearSearchMatchHighlight,
    closeSearchAtMatch,
    commitSearchJump,
    handleSearchMatchSelect,
    startSearch,
  };
}
