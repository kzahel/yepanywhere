import { useEffect, useMemo, useRef } from "react";
import type {
  MarkdownAugment,
  TranscriptDisplayObject,
} from "@yep-anywhere/shared";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { getMessageId } from "@yep-anywhere/shared/transcript/message";
import type { ActiveToolApproval } from "@yep-anywhere/shared/transcript/types";
import type { TranslationFn } from "../i18n";
import {
  isBrowserDebugPerformanceRecording,
  recordBrowserDebugPerformanceMetric,
} from "../lib/browserDebugPerformance";
import { markReloadPerfPhase } from "../lib/diagnostics/reloadPerfProbe";
import { highResolutionNowMs } from "../lib/highResolutionNow";
import { buildSessionDetailRenderItems } from "../lib/sessionDetail/renderItems";
import type { Message } from "../types";
import type { HistorySearchWindow } from "./useHistorySearchWindow";
import type { useWorkflowSchemaFiles } from "./useWorkflowSchemaFiles";

const EMPTY_RENDER_ID_SET: ReadonlySet<string> = new Set();

type WorkflowSchemaFiles = ReturnType<typeof useWorkflowSchemaFiles>;

/**
 * Projects the loaded messages, and any searched older page above them, into
 * render items. Unchanged items keep their identity from the last commit.
 */
export function useTranscriptRenderItems({
  activeToolApproval,
  historySearchWindow,
  markdownAugments,
  olderMessagesCursor,
  provider,
  recentProjectPathLinksEnabled,
  renderedTranscriptMessages,
  resolveWorkflowSchemaFiles,
  t,
  transcriptDisplayObjects,
  workflowSchemaFiles,
  workflowTagsEnabled,
}: {
  activeToolApproval?: ActiveToolApproval;
  historySearchWindow: HistorySearchWindow | null;
  markdownAugments?: Record<string, MarkdownAugment>;
  olderMessagesCursor: string | null;
  provider?: string;
  recentProjectPathLinksEnabled: boolean;
  renderedTranscriptMessages: Message[];
  resolveWorkflowSchemaFiles: WorkflowSchemaFiles["resolve"];
  t: TranslationFn;
  transcriptDisplayObjects: readonly TranscriptDisplayObject[];
  workflowSchemaFiles: WorkflowSchemaFiles["files"];
  workflowTagsEnabled: boolean;
}) {
  const previousRenderItemsRef = useRef<RenderItem[]>([]);
  const renderItems = useMemo(() => {
    const startedAt = highResolutionNowMs();
    markReloadPerfPhase("message_list_preprocess_start", {
      messages:
        renderedTranscriptMessages.length +
        (historySearchWindow?.messages.length ?? 0),
      markdownAugments: Object.keys(markdownAugments ?? {}).length,
      hasActiveToolApproval: !!activeToolApproval,
    });
    const loadedRenderItems = buildSessionDetailRenderItems({
      messages: renderedTranscriptMessages,
      provider,
      markdownAugments,
      activeToolApproval,
      transcriptDisplayObjects,
      recoverUnanchoredBangCommands: true,
      previousRenderItems: previousRenderItemsRef.current,
      recentProjectPathLinksEnabled,
      workflowTagsEnabled,
      workflowSchemaFiles,
    });
    let nextRenderItems = loadedRenderItems;
    if (historySearchWindow) {
      const loadedMessageIds = new Set(
        renderedTranscriptMessages.map((message) => getMessageId(message)),
      );
      const historyMessages = historySearchWindow.messages.filter(
        (message) => !loadedMessageIds.has(getMessageId(message)),
      );
      const historicalRenderItems = buildSessionDetailRenderItems({
        messages: historyMessages,
        provider,
        transcriptDisplayObjects: historySearchWindow.transcriptDisplayObjects,
        previousRenderItems: previousRenderItemsRef.current,
        recentProjectPathLinksEnabled,
        workflowTagsEnabled,
        workflowSchemaFiles,
      });
      if (historicalRenderItems.length > 0) {
        const gapItems: RenderItem[] =
          historySearchWindow.cursor === olderMessagesCursor
            ? []
            : [
                {
                  type: "system" as const,
                  id: `history-search-gap:${historySearchWindow.cursor}`,
                  subtype: "history_search_gap",
                  content: t("sessionSearchHistoryGap"),
                  sourceMessages: [],
                },
              ];
        nextRenderItems = [
          ...historicalRenderItems,
          ...gapItems,
          ...loadedRenderItems,
        ];
      }
    }
    const durationMs = highResolutionNowMs() - startedAt;
    markReloadPerfPhase("message_list_preprocess_end", {
      messages: renderedTranscriptMessages.length,
      renderItems: nextRenderItems.length,
      durationMs,
    });
    if (isBrowserDebugPerformanceRecording()) {
      recordBrowserDebugPerformanceMetric("message-list.preprocess", {
        durationMs,
        count: 1,
      });
    }
    return nextRenderItems;
  }, [
    renderedTranscriptMessages,
    historySearchWindow,
    olderMessagesCursor,
    provider,
    markdownAugments,
    activeToolApproval,
    transcriptDisplayObjects,
    recentProjectPathLinksEnabled,
    workflowTagsEnabled,
    workflowSchemaFiles,
    t,
  ]);
  useEffect(() => {
    resolveWorkflowSchemaFiles(renderItems);
  }, [renderItems, resolveWorkflowSchemaFiles]);
  useEffect(() => {
    previousRenderItemsRef.current = renderItems;
  }, [renderItems]);
  const historySearchSourceMessageIds = useMemo(() => {
    if (!historySearchWindow) return EMPTY_RENDER_ID_SET;
    const loadedMessageIds = new Set(
      renderedTranscriptMessages.map((message) => getMessageId(message)),
    );
    const ids = new Set<string>();
    for (const message of historySearchWindow.messages) {
      const id = getMessageId(message);
      if (id && !loadedMessageIds.has(id)) ids.add(id);
    }
    return ids;
  }, [historySearchWindow, renderedTranscriptMessages]);
  const historySearchRenderIds = useMemo(() => {
    if (historySearchSourceMessageIds.size === 0) return EMPTY_RENDER_ID_SET;
    return new Set(
      renderItems.flatMap((item) =>
        item.sourceMessages.some((message) =>
          historySearchSourceMessageIds.has(getMessageId(message)),
        )
          ? [item.id]
          : [],
      ),
    );
  }, [historySearchSourceMessageIds, renderItems]);

  return { historySearchRenderIds, renderItems };
}
