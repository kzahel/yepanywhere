import { type RefObject, useEffect } from "react";
import { isAtScrollBottom } from "../lib/messageListScrollGeometry";
import { findRenderRow } from "../lib/scrollAnchors";
import type { SessionRouteScrollSnapshot } from "../lib/sessionRouteSnapshots";
import {
  FOLLOW_BOTTOM_TOLERANCE_PX,
  type SessionScrollRestoreDecision,
} from "../lib/sessionScrollBehavior";
import type { TranscriptFollow } from "./useTranscriptFollow";
import type { TranscriptScrollSnapshot } from "./useTranscriptScrollSnapshots";

/** Places the first load: at the retained position, or at the tail. */
export function useInitialTranscriptScroll({
  containerRef,
  displayRenderItemCount,
  follow,
  initialScrollRestoreDecision,
  initialScrollSnapshot,
  mountedTimelineRowCount,
  progressiveRevealActive,
  publishScrollSnapshot,
  snapshot,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  displayRenderItemCount: number;
  follow: TranscriptFollow;
  initialScrollRestoreDecision: SessionScrollRestoreDecision;
  initialScrollSnapshot: SessionRouteScrollSnapshot | null;
  mountedTimelineRowCount: number;
  progressiveRevealActive: boolean;
  publishScrollSnapshot: () => void;
  snapshot: TranscriptScrollSnapshot;
}) {
  const {
    isInitialLoadRef,
    isProgrammaticScrollRef,
    lastHeightRef,
    pendingInitialScrollRestoreRef,
    reportFollowingBottom,
    scrollToBottom,
    setIsScrolledToBottom,
    setNewOutputBelowVisible,
    shouldAutoScrollRef,
  } = follow;
  const { restoreRetainedScrollPosition, updateScrollPositionTimestamp } =
    snapshot;
  // Restore same-tab route scroll before the default first-load follow behavior
  // moves the viewport to the tail.
  const shouldWaitForInitialAnchorRestore =
    initialScrollRestoreDecision === "restore-position" &&
    initialScrollSnapshot?.anchor !== undefined &&
    progressiveRevealActive;
  useEffect(() => {
    if (
      !isInitialLoadRef.current ||
      !initialScrollSnapshot ||
      mountedTimelineRowCount === 0
    ) {
      return;
    }
    if (initialScrollRestoreDecision === "skip") {
      return;
    }
    const content = containerRef.current;
    const container = content?.parentElement;
    if (!content || !container) return;

    isProgrammaticScrollRef.current = true;
    if (initialScrollRestoreDecision === "follow-bottom") {
      pendingInitialScrollRestoreRef.current = null;
      scrollToBottom(container);
      shouldAutoScrollRef.current = true;
      setIsScrolledToBottom(true);
      setNewOutputBelowVisible(false);
    } else {
      const anchor = initialScrollSnapshot.anchor;
      if (
        anchor &&
        progressiveRevealActive &&
        !findRenderRow(content, anchor.id)
      ) {
        isProgrammaticScrollRef.current = false;
        return;
      }
      pendingInitialScrollRestoreRef.current = initialScrollSnapshot;
      restoreRetainedScrollPosition(initialScrollSnapshot);
      shouldAutoScrollRef.current = false;
      setIsScrolledToBottom(false);
      reportFollowingBottom(false);
      setNewOutputBelowVisible(
        initialScrollSnapshot.atBottom &&
          container.scrollHeight >
            initialScrollSnapshot.scrollHeight + FOLLOW_BOTTOM_TOLERANCE_PX &&
          !isAtScrollBottom(container, content),
      );
    }
    lastHeightRef.current = container.scrollHeight;
    isInitialLoadRef.current = false;
    requestAnimationFrame(() => {
      isProgrammaticScrollRef.current = false;
      updateScrollPositionTimestamp();
      publishScrollSnapshot();
    });
  }, [
    initialScrollSnapshot,
    initialScrollRestoreDecision,
    mountedTimelineRowCount,
    publishScrollSnapshot,
    progressiveRevealActive,
    restoreRetainedScrollPosition,
    scrollToBottom,
    updateScrollPositionTimestamp,
    reportFollowingBottom,
    pendingInitialScrollRestoreRef,
    shouldAutoScrollRef,
    setNewOutputBelowVisible,
    lastHeightRef,
    isInitialLoadRef,
    setIsScrolledToBottom,
    isProgrammaticScrollRef,
    containerRef,
  ]);

  // Initial scroll to bottom on first render
  useEffect(() => {
    if (isInitialLoadRef.current && displayRenderItemCount > 0) {
      if (shouldWaitForInitialAnchorRestore) {
        return;
      }
      const container = containerRef.current?.parentElement;
      if (container) {
        scrollToBottom(container);
      }
      isInitialLoadRef.current = false;
    }
  }, [
    displayRenderItemCount,
    scrollToBottom,
    shouldWaitForInitialAnchorRestore,
    isInitialLoadRef,
    containerRef,
  ]);
}
