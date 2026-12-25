import { type RefObject, useCallback } from "react";
import type {
  ConversationThinkingPreviewSlot,
  RenderItem,
} from "@yep-anywhere/shared/transcript/items";
import { getThinkingItemIds } from "../lib/sessionDetail/thinking";
import {
  saveSessionThinkingLatestOnly,
  saveSessionThinkingVisible,
} from "../lib/sessionThinkingPreference";
import type { ConversationViewState } from "./useConversationViewState";
import type { TranscriptFollow } from "./useTranscriptFollow";
import type { PreserveTranscriptScroll } from "./useTranscriptHeightPreservation";
import type { TranscriptThinking } from "./useTranscriptThinking";

/**
 * The reader's controls for activity and thinking rows. Each one changes the
 * transcript's height, so each goes through scroll preservation.
 */
export function useTranscriptDisclosureActions({
  containerRef,
  conversationView,
  conversationViewStateKey,
  follow,
  preserveScrollAfterTranscriptHeightChange,
  renderItems,
  thinking,
  visibleConversationThinkingPreviewSlots,
}: {
  containerRef: RefObject<HTMLDivElement | null>;
  conversationView: ConversationViewState;
  conversationViewStateKey?: string;
  follow: TranscriptFollow;
  preserveScrollAfterTranscriptHeightChange: PreserveTranscriptScroll;
  renderItems: readonly RenderItem[];
  thinking: TranscriptThinking;
  visibleConversationThinkingPreviewSlots: ReadonlySet<ConversationThinkingPreviewSlot>;
}) {
  const { stopFollowingForUserScroll } = follow;
  const {
    setConversationThinkingPreviewState,
    setExpandedConversationActivityIds,
  } = conversationView;
  const {
    setAutoExpandedThinkingItemIds,
    setThinkingExpansionOverrides,
    setThinkingItemsVisible,
    setThinkingLatestOnly,
    thinkingItemsVisible,
    thinkingLatestOnly,
  } = thinking;
  const toggleConversationActivity = useCallback(
    (itemId: string) => {
      stopFollowingForUserScroll(containerRef.current?.parentElement);
      preserveScrollAfterTranscriptHeightChange(
        () => {
          setExpandedConversationActivityIds((previous) => {
            const next = new Set(previous);
            if (next.has(itemId)) {
              next.delete(itemId);
            } else {
              next.add(itemId);
            }
            return next;
          });
        },
        itemId,
        true,
      );
    },
    [
      preserveScrollAfterTranscriptHeightChange,
      stopFollowingForUserScroll,
      setExpandedConversationActivityIds,
      containerRef,
    ],
  );

  const toggleThinkingItemsVisible = useCallback(() => {
    preserveScrollAfterTranscriptHeightChange(() => {
      const next = !thinkingItemsVisible;
      if (next) {
        setConversationThinkingPreviewState({
          stateKey: conversationViewStateKey,
          collapsedSlots: new Set(),
          dismissedSlots: new Set(),
        });
      }
      setThinkingItemsVisible(next);
      saveSessionThinkingVisible(next);
    });
  }, [
    conversationViewStateKey,
    preserveScrollAfterTranscriptHeightChange,
    thinkingItemsVisible,
    setConversationThinkingPreviewState,
    setThinkingItemsVisible,
  ]);

  const toggleConversationThinkingPreview = useCallback(
    (slot: ConversationThinkingPreviewSlot) => {
      preserveScrollAfterTranscriptHeightChange(() => {
        setConversationThinkingPreviewState((previous) => {
          const collapsedSlots = new Set(
            previous.stateKey === conversationViewStateKey
              ? previous.collapsedSlots
              : [],
          );
          if (collapsedSlots.has(slot)) {
            collapsedSlots.delete(slot);
          } else {
            collapsedSlots.add(slot);
          }
          return {
            stateKey: conversationViewStateKey,
            collapsedSlots,
            dismissedSlots:
              previous.stateKey === conversationViewStateKey
                ? previous.dismissedSlots
                : new Set(),
          };
        });
      });
    },
    [
      conversationViewStateKey,
      preserveScrollAfterTranscriptHeightChange,
      setConversationThinkingPreviewState,
    ],
  );

  const dismissConversationThinkingPreview = useCallback(
    (slot: ConversationThinkingPreviewSlot) => {
      preserveScrollAfterTranscriptHeightChange(() => {
        setConversationThinkingPreviewState((previous) => {
          const dismissedSlots = new Set(
            previous.stateKey === conversationViewStateKey
              ? previous.dismissedSlots
              : [],
          );
          dismissedSlots.add(slot);
          return {
            stateKey: conversationViewStateKey,
            collapsedSlots:
              previous.stateKey === conversationViewStateKey
                ? previous.collapsedSlots
                : new Set(),
            dismissedSlots,
          };
        });
        const hasRemainingPreview = Array.from(
          visibleConversationThinkingPreviewSlots,
        ).some((visibleSlot) => visibleSlot !== slot);
        if (!hasRemainingPreview) {
          setThinkingItemsVisible(false);
          saveSessionThinkingVisible(false);
        }
      });
    },
    [
      conversationViewStateKey,
      preserveScrollAfterTranscriptHeightChange,
      visibleConversationThinkingPreviewSlots,
      setConversationThinkingPreviewState,
      setThinkingItemsVisible,
    ],
  );

  // The explicit "show me everything" gesture: auto-expand every thinking
  // block currently in the transcript (historical blocks included, unlike the
  // all-new policy's since-mount seeding). Earlier manual collapses yield to
  // it; manual-open pins are unaffected. See
  // topics/thinking-expand-latest-only.md.
  const expandAllThinkingItems = useCallback(() => {
    setAutoExpandedThinkingItemIds(getThinkingItemIds(renderItems));
    setThinkingExpansionOverrides((previous) => {
      if (!Object.values(previous).includes(false)) return previous;
      return Object.fromEntries(
        Object.entries(previous).filter(([, open]) => open),
      );
    });
  }, [
    renderItems,
    setThinkingExpansionOverrides,
    setAutoExpandedThinkingItemIds,
  ]);

  // Right-click / long-press on the thought-transcript toggle. From hidden or
  // latest-only it reveals thinking and expands the full history; from the
  // everything-expanded state it drops back to latest-only.
  const toggleThinkingLatestOnly = useCallback(() => {
    preserveScrollAfterTranscriptHeightChange(() => {
      if (!thinkingItemsVisible || thinkingLatestOnly) {
        if (!thinkingItemsVisible) {
          setThinkingItemsVisible(true);
          saveSessionThinkingVisible(true);
          setConversationThinkingPreviewState({
            stateKey: conversationViewStateKey,
            collapsedSlots: new Set(),
            dismissedSlots: new Set(),
          });
        }
        if (thinkingLatestOnly) {
          setThinkingLatestOnly(false);
          saveSessionThinkingLatestOnly(false);
        }
        expandAllThinkingItems();
        return;
      }
      setThinkingLatestOnly(true);
      saveSessionThinkingLatestOnly(true);
    });
  }, [
    expandAllThinkingItems,
    conversationViewStateKey,
    preserveScrollAfterTranscriptHeightChange,
    thinkingItemsVisible,
    thinkingLatestOnly,
    setThinkingItemsVisible,
    setThinkingLatestOnly,
    setConversationThinkingPreviewState,
  ]);

  return {
    dismissConversationThinkingPreview,
    toggleConversationActivity,
    toggleConversationThinkingPreview,
    toggleThinkingItemsVisible,
    toggleThinkingLatestOnly,
  };
}
