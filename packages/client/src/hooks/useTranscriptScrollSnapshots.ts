import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
} from "react";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import {
  isBrowserDebugPerformanceRecording,
  recordBrowserDebugPerformanceMetric,
} from "../lib/browserDebugPerformance";
import { highResolutionNowMs } from "../lib/highResolutionNow";
import { isAtScrollBottom } from "../lib/messageListScrollGeometry";
import {
  findFallbackRenderAnchorRow,
  findRenderRow,
  getFirstVisibleRenderAnchor,
  restoreScrollToAnchorRow,
} from "../lib/scrollAnchors";
import type { RenderTurnGroup } from "../lib/sessionDetail/renderItems";
import type { SessionRouteScrollSnapshot } from "../lib/sessionRouteSnapshots";
import {
  deriveVisibleSessionScrollCursor,
  getLatestSeenTurnRenderKey,
} from "../lib/sessionScrollCursor";
import { getTranscriptPositionTimestampMs } from "../lib/transcriptPositionTimestamp";
import type { TranscriptFollow } from "./useTranscriptFollow";
import type { TranscriptPosition } from "./useTranscriptPosition";

// Scroll snapshots are warm-restore hints, not live state: capture involves a
// full anchor walk (rect reads), so per-tick publishes coalesce to a trailing
// capture; leave/settle paths still publish immediately.
const SCROLL_SNAPSHOT_PUBLISH_DEBOUNCE_MS = 200;

/** Reads and restores a retained scroll position against the mounted rows. */
export function useTranscriptScrollSnapshot({
  containerRef,
  displayRenderItemsRef,
  follow,
  position,
  turnActive,
  turnGroups,
  turnGroupsRef,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  displayRenderItemsRef: RefObject<readonly RenderItem[]>;
  follow: TranscriptFollow;
  position: TranscriptPosition;
  turnActive: boolean;
  turnGroups: readonly RenderTurnGroup[];
  turnGroupsRef: RefObject<readonly RenderTurnGroup[]>;
}) {
  const { isScrolledToBottom, lastHeightRef, shouldAutoScrollRef } = follow;
  const { publishTranscriptPosition, scrollPositionTimestampMsRef } = position;
  const turnActiveRef = useRef(turnActive);
  turnActiveRef.current = turnActive;
  const restoreRetainedScrollPosition = useCallback(
    (snapshot: SessionRouteScrollSnapshot) => {
      const content = containerRef.current;
      const container = content?.parentElement;
      if (!content || !container) return false;

      let restored = false;
      const anchor = snapshot.anchor;
      if (anchor) {
        const row = findRenderRow(content, anchor.id);
        const fallbackRow = row
          ? null
          : findFallbackRenderAnchorRow(
              content,
              anchor,
              displayRenderItemsRef.current,
            );
        const targetRow = row ?? fallbackRow;
        if (targetRow) {
          restoreScrollToAnchorRow(container, targetRow, anchor.topOffset);
          restored = true;
        }
      }
      if (!restored) {
        const maxScrollTop = Math.max(
          0,
          container.scrollHeight - container.clientHeight,
        );
        container.scrollTop = Math.min(snapshot.scrollTop, maxScrollTop);
      }
      lastHeightRef.current = container.scrollHeight;
      return true;
    },
    [displayRenderItemsRef, lastHeightRef, containerRef],
  );
  const latestSeenTurnRenderKey = useMemo(
    () => getLatestSeenTurnRenderKey(turnGroups),
    [turnGroups],
  );
  const updateScrollPositionTimestamp = useCallback(() => {
    const content = containerRef.current;
    const container = content?.parentElement;
    if (!content || !container) return;
    if (isAtScrollBottom(container, content)) {
      scrollPositionTimestampMsRef.current = null;
      publishTranscriptPosition();
      return;
    }
    const startedAtMs = isBrowserDebugPerformanceRecording()
      ? highResolutionNowMs()
      : null;
    const timestampMs = getTranscriptPositionTimestampMs(
      content,
      container,
      turnGroupsRef.current,
      displayRenderItemsRef.current,
    );
    if (startedAtMs !== null) {
      recordBrowserDebugPerformanceMetric("message-list.scroll-position", {
        durationMs: highResolutionNowMs() - startedAtMs,
        category: "settled",
      });
    }
    scrollPositionTimestampMsRef.current = timestampMs;
    publishTranscriptPosition();
  }, [
    publishTranscriptPosition,
    scrollPositionTimestampMsRef,
    turnGroupsRef,
    containerRef,
    displayRenderItemsRef,
  ]);

  const captureScrollSnapshot = useCallback(
    (container: HTMLElement, content: HTMLDivElement) => {
      const atBottom = isAtScrollBottom(container, content);
      const fallbackAnchor =
        getFirstVisibleRenderAnchor(
          content,
          container,
          displayRenderItemsRef.current,
        ) ?? undefined;
      const rowsById = new Map<string, HTMLElement>();
      for (const row of content.querySelectorAll<HTMLElement>(
        "[data-render-id]",
      )) {
        const id = row.dataset.renderId;
        if (id && !rowsById.has(id)) {
          rowsById.set(id, row);
        }
      }
      const cursor = deriveVisibleSessionScrollCursor({
        scrollContainer: container,
        groups: turnGroupsRef.current,
        rowsById,
        allItems: displayRenderItemsRef.current,
        turnActive: turnActiveRef.current,
      });
      const anchor = cursor.anchor ?? fallbackAnchor;
      return {
        atBottom,
        scrollTop: container.scrollTop,
        scrollHeight: container.scrollHeight,
        clientHeight: container.clientHeight,
        ...(anchor ? { anchor } : {}),
        ...(cursor.completedTurn
          ? { completedTurn: cursor.completedTurn }
          : {}),
        ...(cursor.seenTurn ? { seenTurn: cursor.seenTurn } : {}),
        following: shouldAutoScrollRef.current,
        updatedAtMs: Date.now(),
      };
    },
    [turnGroupsRef, shouldAutoScrollRef, displayRenderItemsRef],
  );

  useEffect(() => {
    if (isScrolledToBottom) {
      scrollPositionTimestampMsRef.current = null;
      publishTranscriptPosition();
    }
  }, [
    isScrolledToBottom,
    publishTranscriptPosition,
    scrollPositionTimestampMsRef,
  ]);

  return {
    captureScrollSnapshot,
    latestSeenTurnRenderKey,
    restoreRetainedScrollPosition,
    updateScrollPositionTimestamp,
  };
}

export type TranscriptScrollSnapshot = ReturnType<
  typeof useTranscriptScrollSnapshot
>;

/**
 * Publishes the position a later visit restores: after scrolling settles, as
 * new turns are seen at the tail, on leaving, and after a prefix trim. Nothing
 * is published while progressive hydration still hides rows.
 */
export function useTranscriptScrollSnapshotPublishing({
  activeWindowTrimRevision,
  containerRef,
  follow,
  inert,
  onScrollSnapshotChange,
  progressiveHydrationActive,
  snapshot,
}: {
  activeWindowTrimRevision: number;
  containerRef: RefObject<HTMLDivElement | null>;
  follow: TranscriptFollow;
  inert: boolean;
  onScrollSnapshotChange?: (snapshot: SessionRouteScrollSnapshot) => void;
  progressiveHydrationActive: boolean;
  snapshot: TranscriptScrollSnapshot;
}) {
  const { scrollToBottom, shouldAutoScrollRef } = follow;
  const {
    captureScrollSnapshot,
    latestSeenTurnRenderKey,
    updateScrollPositionTimestamp,
  } = snapshot;
  const scrollSnapshotWritesSuppressedRef = useRef(false);
  const previousScrollSnapshotWritesSuppressedRef = useRef(false);
  const previousActiveWindowTrimRevisionRef = useRef(activeWindowTrimRevision);
  const scrollSnapshotWritesSuppressed = progressiveHydrationActive;
  scrollSnapshotWritesSuppressedRef.current = scrollSnapshotWritesSuppressed;
  const publishScrollSnapshot = useCallback(() => {
    if (scrollSnapshotWritesSuppressedRef.current || !onScrollSnapshotChange) {
      return;
    }
    const content = containerRef.current;
    const container = content?.parentElement;
    if (!content || !container) return;
    onScrollSnapshotChange(captureScrollSnapshot(container, content));
  }, [captureScrollSnapshot, onScrollSnapshotChange, containerRef]);

  useEffect(() => {
    if (
      inert ||
      !latestSeenTurnRenderKey ||
      !shouldAutoScrollRef.current ||
      scrollSnapshotWritesSuppressedRef.current
    ) {
      return;
    }
    const frame = requestAnimationFrame(publishScrollSnapshot);
    return () => cancelAnimationFrame(frame);
  }, [
    inert,
    latestSeenTurnRenderKey,
    publishScrollSnapshot,
    shouldAutoScrollRef,
  ]);

  const scrollSnapshotPublishTimerRef = useRef<ReturnType<
    typeof setTimeout
  > | null>(null);
  const clearScrollSnapshotPublishTimer = useCallback(() => {
    if (scrollSnapshotPublishTimerRef.current !== null) {
      clearTimeout(scrollSnapshotPublishTimerRef.current);
      scrollSnapshotPublishTimerRef.current = null;
    }
  }, []);
  const publishSettledScrollState = useCallback(() => {
    updateScrollPositionTimestamp();
    publishScrollSnapshot();
  }, [publishScrollSnapshot, updateScrollPositionTimestamp]);
  const scheduleSettledScrollState = useCallback(() => {
    clearScrollSnapshotPublishTimer();
    scrollSnapshotPublishTimerRef.current = setTimeout(() => {
      scrollSnapshotPublishTimerRef.current = null;
      publishSettledScrollState();
    }, SCROLL_SNAPSHOT_PUBLISH_DEBOUNCE_MS);
  }, [clearScrollSnapshotPublishTimer, publishSettledScrollState]);

  // Leave-time capture: flush the pending trailing capture and publish once
  // on unmount or on becoming inert — not on listener re-attachment.
  useEffect(() => {
    if (inert) {
      return;
    }
    return () => {
      clearScrollSnapshotPublishTimer();
      publishScrollSnapshot();
    };
  }, [inert, clearScrollSnapshotPublishTimer, publishScrollSnapshot]);

  useEffect(() => {
    const wasSuppressed = previousScrollSnapshotWritesSuppressedRef.current;
    previousScrollSnapshotWritesSuppressedRef.current =
      scrollSnapshotWritesSuppressed;
    if (inert || scrollSnapshotWritesSuppressed || !wasSuppressed) {
      return;
    }
    publishScrollSnapshot();
  }, [inert, publishScrollSnapshot, scrollSnapshotWritesSuppressed]);

  useLayoutEffect(() => {
    const previousRevision = previousActiveWindowTrimRevisionRef.current;
    previousActiveWindowTrimRevisionRef.current = activeWindowTrimRevision;
    if (activeWindowTrimRevision <= previousRevision) {
      return;
    }

    const container = containerRef.current?.parentElement;
    if (container && shouldAutoScrollRef.current) {
      scrollToBottom(container);
    }
    // Replace any route-memory anchor that referenced a removed prefix row,
    // including when a user-scroll race correctly prevents a forced jump.
    publishScrollSnapshot();
  }, [
    activeWindowTrimRevision,
    publishScrollSnapshot,
    scrollToBottom,
    containerRef,
    shouldAutoScrollRef,
  ]);

  return { publishScrollSnapshot, scheduleSettledScrollState };
}
