import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import type {
  ConversationThinkingPreviewSlot,
  RenderItem,
} from "@yep-anywhere/shared/transcript/items";
import {
  isBrowserDebugPerformanceRecording,
  recordBrowserDebugPerformanceMetric,
} from "../lib/browserDebugPerformance";
import { markReloadPerfPhase } from "../lib/diagnostics/reloadPerfProbe";
import { highResolutionNowMs } from "../lib/highResolutionNow";
import {
  projectConversationView,
  windowConversationViewItems,
} from "../lib/sessionDetail/conversationView";
import {
  getDisplayRenderItems,
  groupRenderItemsIntoTurns,
  type RenderTurnGroup,
  stabilizeRenderTurnGroups,
} from "../lib/sessionDetail/renderItems";
import { reuseEqualSet } from "../lib/sessionDetail/transcriptSetReuse";
import { stabilizeRenderItems } from "../lib/stableRenderItems";
import type { Message } from "../types";
import {
  type ConversationViewState,
  EMPTY_THINKING_PREVIEW_SLOTS,
} from "./useConversationViewState";
import type { HistorySearchWindow } from "./useHistorySearchWindow";

/**
 * The render items this view shows: hidden thinking and collapsed rewound
 * groups removed, then Conversation View's window and activity summaries.
 */
export function useTranscriptDisplayItems({
  conversationView,
  effectiveConversationViewEnabled,
  expandedRewoundGroups,
  historySearchWindow,
  isProcessing,
  isStreaming,
  mcpAppViews,
  nowMs,
  renderItems,
  thinkingItemsVisible,
}: {
  conversationView: ConversationViewState;
  effectiveConversationViewEnabled: boolean;
  expandedRewoundGroups: ReadonlySet<string>;
  historySearchWindow: HistorySearchWindow | null;
  isProcessing: boolean;
  isStreaming: boolean;
  mcpAppViews: boolean;
  nowMs: number;
  renderItems: RenderItem[];
  thinkingItemsVisible: boolean;
}) {
  const {
    additionalConversationTurns,
    conversationViewTurnLimit,
    conversationWindowIsBounded,
    dismissedConversationThinkingPreviewSlots,
    expandedConversationActivityIds,
  } = conversationView;
  const fullDisplayRenderItems = useMemo(
    () =>
      getDisplayRenderItems(renderItems, {
        thinkingItemsVisible,
        expandedRewoundGroups,
      }),
    [expandedRewoundGroups, renderItems, thinkingItemsVisible],
  );
  const conversationWindow = useMemo(
    () =>
      effectiveConversationViewEnabled &&
      conversationWindowIsBounded &&
      !historySearchWindow
        ? windowConversationViewItems(
            fullDisplayRenderItems,
            conversationViewTurnLimit + additionalConversationTurns,
          )
        : {
            hiddenTurnCount: 0,
            items: fullDisplayRenderItems,
            visibleTurnCount: 0,
          },
    [
      additionalConversationTurns,
      conversationViewTurnLimit,
      effectiveConversationViewEnabled,
      conversationWindowIsBounded,
      fullDisplayRenderItems,
      historySearchWindow,
    ],
  );
  const previousConversationRenderItemsRef = useRef<readonly RenderItem[]>([]);
  const displayRenderItems = useMemo(() => {
    if (!effectiveConversationViewEnabled) return fullDisplayRenderItems;
    const startedAt = highResolutionNowMs();
    const projected = projectConversationView(conversationWindow.items, {
      active: isProcessing || isStreaming,
      dismissedThinkingPreviewSlots: dismissedConversationThinkingPreviewSlots,
      expandedActivityIds: expandedConversationActivityIds,
      nowMs,
      mcpAppViews,
    });
    if (isBrowserDebugPerformanceRecording()) {
      recordBrowserDebugPerformanceMetric(
        "message-list.conversation-projection",
        {
          durationMs: highResolutionNowMs() - startedAt,
          category: isProcessing || isStreaming ? "active" : "idle",
        },
      );
    }
    return stabilizeRenderItems(
      previousConversationRenderItemsRef.current,
      projected,
    );
  }, [
    conversationWindow.items,
    dismissedConversationThinkingPreviewSlots,
    effectiveConversationViewEnabled,
    expandedConversationActivityIds,
    fullDisplayRenderItems,
    isProcessing,
    isStreaming,
    mcpAppViews,
    nowMs,
  ]);
  useEffect(() => {
    previousConversationRenderItemsRef.current =
      effectiveConversationViewEnabled ? displayRenderItems : [];
  }, [displayRenderItems, effectiveConversationViewEnabled]);
  const previousVisibleThinkingPreviewSlotsRef = useRef<
    ReadonlySet<ConversationThinkingPreviewSlot>
  >(EMPTY_THINKING_PREVIEW_SLOTS);
  const visibleConversationThinkingPreviewSlots = useMemo(() => {
    const slots = new Set<ConversationThinkingPreviewSlot>();
    for (const item of displayRenderItems) {
      if (item.type !== "conversation_activity") continue;
      for (const preview of item.thinkingPreviews ?? []) {
        slots.add(preview.slot);
      }
    }
    return reuseEqualSet(previousVisibleThinkingPreviewSlotsRef.current, slots);
  }, [displayRenderItems]);
  useEffect(() => {
    previousVisibleThinkingPreviewSlotsRef.current =
      visibleConversationThinkingPreviewSlots;
  }, [visibleConversationThinkingPreviewSlots]);

  return {
    conversationWindow,
    displayRenderItems,
    visibleConversationThinkingPreviewSlots,
  };
}

/** Groups display items into turns and records each commit's render timing. */
export function useTranscriptTurnGroups({
  displayRenderItems,
  effectiveConversationViewEnabled,
  renderedTranscriptMessages,
  transcriptRenderStartedAtMs,
}: {
  displayRenderItems: readonly RenderItem[];
  effectiveConversationViewEnabled: boolean;
  renderedTranscriptMessages: readonly Message[];
  transcriptRenderStartedAtMs: number | null;
}) {
  const previousTurnGroupsRef = useRef<readonly RenderTurnGroup[]>([]);
  const turnGroups = useMemo(() => {
    const startedAt = highResolutionNowMs();
    const grouped = stabilizeRenderTurnGroups(
      previousTurnGroupsRef.current,
      groupRenderItemsIntoTurns(displayRenderItems),
    );
    const durationMs = highResolutionNowMs() - startedAt;
    markReloadPerfPhase("message_list_group_end", {
      renderItems: displayRenderItems.length,
      turnGroups: grouped.length,
      durationMs,
    });
    if (isBrowserDebugPerformanceRecording()) {
      recordBrowserDebugPerformanceMetric("message-list.group", {
        durationMs,
      });
    }
    return grouped;
  }, [displayRenderItems]);
  useEffect(() => {
    previousTurnGroupsRef.current = turnGroups;
  }, [turnGroups]);
  useLayoutEffect(() => {
    markReloadPerfPhase("message_list_commit_effect", {
      messages: renderedTranscriptMessages.length,
      renderItems: displayRenderItems.length,
      turnGroups: turnGroups.length,
    });
    if (isBrowserDebugPerformanceRecording()) {
      recordBrowserDebugPerformanceMetric("message-list.commit", {
        durationMs:
          transcriptRenderStartedAtMs === null
            ? 0
            : highResolutionNowMs() - transcriptRenderStartedAtMs,
        category: effectiveConversationViewEnabled
          ? "conversation-view"
          : "full-transcript",
      });
    }
  });

  return turnGroups;
}
