import { type RefObject, useCallback, useLayoutEffect, useRef } from "react";
import { isNearScrollBottom } from "../lib/messageListScrollGeometry";
import {
  findReadingAnchor,
  findRenderRow,
  getFirstVisibleRenderAnchor,
  restoreScrollToAnchorRow,
} from "../lib/scrollAnchors";
import type { TranscriptFollow } from "./useTranscriptFollow";

export type PreserveTranscriptScroll = ReturnType<
  typeof useTranscriptHeightPreservation
>["preserveScrollAfterTranscriptHeightChange"];

/** Holds what the reader is looking at while the transcript changes height. */
export function useTranscriptHeightPreservation({
  containerRef,
  conversationViewStateKey,
  follow,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  conversationViewStateKey?: string;
  follow: TranscriptFollow;
}) {
  const {
    disclosureHeightChangeRestoreRef,
    isProgrammaticScrollRef,
    lastHeightRef,
    pendingInitialScrollRestoreRef,
    scrollToBottom,
    shouldAutoScrollRef,
  } = follow;
  const pendingHeightChangeRestoreRef = useRef<(() => void) | null>(null);
  const heightChangeRestoreFramesRef = useRef(new Set<{ id: number }>());
  useLayoutEffect(() => {
    void conversationViewStateKey;
    disclosureHeightChangeRestoreRef.current = null;
  }, [conversationViewStateKey, disclosureHeightChangeRestoreRef]);
  useLayoutEffect(
    () => () => {
      disclosureHeightChangeRestoreRef.current = null;
      pendingHeightChangeRestoreRef.current = null;
      for (const frame of heightChangeRestoreFramesRef.current) {
        cancelAnimationFrame(frame.id);
      }
      heightChangeRestoreFramesRef.current.clear();
    },
    [disclosureHeightChangeRestoreRef],
  );
  useLayoutEffect(() => {
    const restore = pendingHeightChangeRestoreRef.current;
    pendingHeightChangeRestoreRef.current = null;
    restore?.();
  });

  const preserveScrollAfterTranscriptHeightChange = useCallback(
    (
      mutate: () => void,
      preferredAnchorId?: string,
      forcePreferredAnchor = false,
    ) => {
      const messageList = containerRef.current;
      const scrollContainer = messageList?.parentElement;
      disclosureHeightChangeRestoreRef.current = null;
      if (!messageList || !scrollContainer) {
        mutate();
        return;
      }

      const wasAtBottom =
        !forcePreferredAnchor && isNearScrollBottom(scrollContainer);
      const scrollTopBefore = scrollContainer.scrollTop;
      const scrollHeightBefore = scrollContainer.scrollHeight;
      const preferredAnchorRow =
        !wasAtBottom && preferredAnchorId
          ? findRenderRow(messageList, preferredAnchorId)
          : null;
      const anchorBefore = wasAtBottom
        ? null
        : preferredAnchorRow && preferredAnchorId
          ? {
              id: preferredAnchorId,
              topOffset:
                preferredAnchorRow.getBoundingClientRect().top -
                scrollContainer.getBoundingClientRect().top,
            }
          : getFirstVisibleRenderAnchor(messageList, scrollContainer);

      const restore = () => {
        const nextMessageList = containerRef.current;
        const nextScrollContainer = nextMessageList?.parentElement;
        if (!nextMessageList || !nextScrollContainer) return;
        isProgrammaticScrollRef.current = true;

        if (wasAtBottom) {
          scrollToBottom(nextScrollContainer);
          return;
        }

        let restoredFromAnchor = false;
        if (anchorBefore && nextMessageList) {
          const row = findRenderRow(nextMessageList, anchorBefore.id);
          if (row) {
            const containerRect = nextScrollContainer.getBoundingClientRect();
            const rowRect = row.getBoundingClientRect();
            nextScrollContainer.scrollTop = Math.max(
              0,
              nextScrollContainer.scrollTop +
                rowRect.top -
                containerRect.top -
                anchorBefore.topOffset,
            );
            restoredFromAnchor = true;
          }
        }

        if (!restoredFromAnchor) {
          if (forcePreferredAnchor) {
            disclosureHeightChangeRestoreRef.current = null;
          }
          const heightDelta =
            nextScrollContainer.scrollHeight - scrollHeightBefore;
          nextScrollContainer.scrollTop = Math.max(
            0,
            scrollTopBefore + heightDelta,
          );
        }
        lastHeightRef.current = nextScrollContainer.scrollHeight;
        requestAnimationFrame(() => {
          isProgrammaticScrollRef.current = false;
        });
      };
      if (forcePreferredAnchor) {
        // Explicit disclosure keeps the clicked row fixed before paint.
        pendingHeightChangeRestoreRef.current = restore;
        // Lazy renderer content/styles can grow after this React commit.
        // Keep the same anchor through those resizes until reader intent wins.
        disclosureHeightChangeRestoreRef.current = restore;
      } else {
        // Mode/window changes also rebuild the retained transcript window;
        // let that projection settle before restoring its visible anchor.
        // Both projection-settling frames belong to this mounted view. A late
        // restore used to write detached DOM and start a fresh follow timer
        // after the observer's unmount cleanup had already cancelled it.
        const scheduleRestoreFrame = (callback: () => void) => {
          const frame = { id: 0 };
          heightChangeRestoreFramesRef.current.add(frame);
          frame.id = requestAnimationFrame(() => {
            heightChangeRestoreFramesRef.current.delete(frame);
            callback();
          });
        };
        scheduleRestoreFrame(() => scheduleRestoreFrame(restore));
      }
      mutate();
    },
    [
      scrollToBottom,
      isProgrammaticScrollRef,
      disclosureHeightChangeRestoreRef,
      containerRef,
      lastHeightRef,
    ],
  );

  // Late bodies must not move what is being read. Following the tail and a
  // pending restore already decide the position. A held disclosure does too,
  // but has to apply in the commit: rows that shrink can leave the browser
  // clamped to the bottom, which would read as the reader returning to follow.
  const captureReadingPosition = useCallback(() => {
    const messageList = containerRef.current;
    const scrollContainer = messageList?.parentElement;
    if (
      !messageList ||
      !scrollContainer ||
      shouldAutoScrollRef.current ||
      pendingInitialScrollRestoreRef.current ||
      heightChangeRestoreFramesRef.current.size > 0
    ) {
      return null;
    }
    if (disclosureHeightChangeRestoreRef.current)
      return disclosureHeightChangeRestoreRef.current;
    const anchor = findReadingAnchor(messageList, scrollContainer);
    if (!anchor) return null;
    return () => {
      const row = findRenderRow(messageList, anchor.id);
      if (!row) return;
      isProgrammaticScrollRef.current = true;
      restoreScrollToAnchorRow(scrollContainer, row, anchor.topOffset);
      lastHeightRef.current = scrollContainer.scrollHeight;
      requestAnimationFrame(() => {
        isProgrammaticScrollRef.current = false;
      });
    };
  }, [
    shouldAutoScrollRef,
    lastHeightRef,
    disclosureHeightChangeRestoreRef,
    pendingInitialScrollRestoreRef,
    isProgrammaticScrollRef,
    containerRef,
  ]);

  return { captureReadingPosition, preserveScrollAfterTranscriptHeightChange };
}
