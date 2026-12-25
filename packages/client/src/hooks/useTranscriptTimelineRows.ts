import { useCallback, useEffect, useMemo, useRef } from "react";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import type { BtwAsideTimelineItem } from "../components/chunkedTimelinePrepend";
import type {
  DeferredMessage,
  InlineProjectQueueMessage,
  PendingMessage,
} from "../components/ComposerTailRows";
import { MESSAGE_STALE_THRESHOLD_MS } from "../lib/messageAge";
import { buildComposerTailDisplayRows } from "../lib/sessionDetail/composerTail";
import {
  getLatestVisibleTimestampMs,
  type RenderTurnGroup,
} from "../lib/sessionDetail/renderItems";
import { selectLatestCorrectablePrompt } from "../lib/sessionDetail/search";
import {
  buildTimelineEntryDisplayRows,
  buildVisibleTimelineEntries,
  type RenderTimelineEntry,
  stabilizeTimelineEntryDisplayRows,
  type TimelineEntryDisplayRow,
} from "../lib/sessionDetail/timeline";

export type TranscriptTimelineEntry = RenderTimelineEntry<
  RenderTurnGroup,
  BtwAsideTimelineItem
>;
type TranscriptTimelineRow = TimelineEntryDisplayRow<
  RenderTurnGroup,
  BtwAsideTimelineItem
>;

/**
 * What the timeline is built from: the visible turns with `/btw` asides placed
 * between them, and the pending and queued rows below them.
 */
export function useTranscriptTimelineEntries({
  btwAsides,
  deferredMessages,
  displayRenderItems,
  nowMs,
  onCorrectLatestUserMessage,
  pendingMessages,
  projectQueueMessages,
  renderItems,
  visibleTurnGroups,
}: {
  btwAsides: BtwAsideTimelineItem[];
  deferredMessages: DeferredMessage[];
  displayRenderItems: readonly RenderItem[];
  nowMs: number;
  onCorrectLatestUserMessage?: (messageId: string, content: string) => void;
  pendingMessages: PendingMessage[];
  projectQueueMessages: InlineProjectQueueMessage[];
  renderItems: readonly RenderItem[];
  visibleTurnGroups: readonly RenderTurnGroup[];
}) {
  const latestVisibleTimestampMs = useMemo(
    () =>
      getLatestVisibleTimestampMs({
        asides: btwAsides,
        deferredMessages,
        displayRenderItems,
        pendingMessages,
        projectQueueMessages,
      }),
    [
      displayRenderItems,
      pendingMessages,
      deferredMessages,
      projectQueueMessages,
      btwAsides,
    ],
  );
  const composerTailRows = useMemo(
    () =>
      buildComposerTailDisplayRows({
        deferredMessages,
        latestVisibleTimestampMs,
        nowMs,
        pendingMessages,
        projectQueueMessages,
        staleThresholdMs: MESSAGE_STALE_THRESHOLD_MS,
      }),
    [
      pendingMessages,
      deferredMessages,
      projectQueueMessages,
      latestVisibleTimestampMs,
      nowMs,
    ],
  );
  const latestCorrectablePrompt = useMemo(() => {
    if (!onCorrectLatestUserMessage) return null;
    return selectLatestCorrectablePrompt(renderItems);
  }, [renderItems, onCorrectLatestUserMessage]);
  const visibleTimelineEntries = useMemo(() => {
    return buildVisibleTimelineEntries({
      asides: btwAsides,
      turnGroups: visibleTurnGroups,
    });
  }, [btwAsides, visibleTurnGroups]);

  return {
    composerTailRows,
    latestCorrectablePrompt,
    latestVisibleTimestampMs,
    visibleTimelineEntries,
  };
}

/** Display rows for the mounted entries; unchanged rows keep their identity. */
export function useTranscriptTimelineRows({
  latestCorrectablePrompt,
  latestVisibleTimestampMs,
  nowMs,
  progressiveTimelineEntries,
}: {
  latestCorrectablePrompt: { id: string } | null;
  latestVisibleTimestampMs: number | null;
  nowMs: number;
  progressiveTimelineEntries: readonly TranscriptTimelineEntry[];
}) {
  const previousTimelineEntryRowsRef = useRef<
    readonly TimelineEntryDisplayRow<RenderTurnGroup, BtwAsideTimelineItem>[]
  >([]);
  const timelineEntryRows = useMemo(() => {
    const nextRows = buildTimelineEntryDisplayRows({
      entries: progressiveTimelineEntries,
      latestCorrectablePromptId: latestCorrectablePrompt?.id ?? null,
      latestVisibleTimestampMs,
      nowMs,
    });
    return stabilizeTimelineEntryDisplayRows(
      previousTimelineEntryRowsRef.current,
      nextRows,
    );
  }, [
    progressiveTimelineEntries,
    latestCorrectablePrompt?.id,
    latestVisibleTimestampMs,
    nowMs,
  ]);
  useEffect(() => {
    previousTimelineEntryRowsRef.current = timelineEntryRows;
  }, [timelineEntryRows]);

  return timelineEntryRows;
}

/** Which prompts can be forked before, or trimmed to. */
export function useTranscriptPromptAnchors({
  clientTailActive,
  conversationWindow,
  hasOlderMessages,
  historySearchRenderIds,
  timelineEntryRows,
}: {
  clientTailActive: boolean;
  conversationWindow: { hiddenTurnCount: number };
  hasOlderMessages: boolean;
  historySearchRenderIds: ReadonlySet<string>;
  timelineEntryRows: readonly TranscriptTimelineRow[];
}) {
  const firstPromptActionId = useMemo(() => {
    for (const row of timelineEntryRows) {
      if (row.kind === "user" && row.allowsPromptActions) {
        return row.item.id;
      }
      if (row.kind !== "assistant") continue;
      const prompt = row.rows.find(
        (candidate) =>
          candidate.kind === "item" && candidate.allowsPromptActions,
      );
      if (prompt?.kind === "item") return prompt.item.id;
    }
    return null;
  }, [timelineEntryRows]);
  const canForkBeforePrompt = useCallback(
    (messageId: string) =>
      !historySearchRenderIds.has(messageId) &&
      (messageId !== firstPromptActionId ||
        hasOlderMessages ||
        clientTailActive ||
        conversationWindow.hiddenTurnCount > 0),
    [
      clientTailActive,
      conversationWindow.hiddenTurnCount,
      firstPromptActionId,
      hasOlderMessages,
      historySearchRenderIds,
    ],
  );
  const canTrimHistoryAnchor = useCallback(
    (messageId: string) => !historySearchRenderIds.has(messageId),
    [historySearchRenderIds],
  );

  return { canForkBeforePrompt, canTrimHistoryAnchor };
}
