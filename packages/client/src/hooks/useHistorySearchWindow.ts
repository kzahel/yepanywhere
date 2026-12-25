import { useCallback, useLayoutEffect, useState } from "react";
import type { TranscriptDisplayObject } from "@yep-anywhere/shared";
import type { GetSessionResult } from "../lib/sourceRuntimeTypes";
import type { Message } from "../types";

export interface HistorySearchWindow {
  cursor: string;
  messages: Message[];
  stateKey: string;
  transcriptDisplayObjects: readonly TranscriptDisplayObject[];
}

/**
 * One older page shown for a search match before it is loaded. It belongs to
 * one session and view mode, and closes when either changes or the transcript
 * goes inert.
 */
export function useHistorySearchWindow({
  conversationViewStateKey,
  effectiveConversationViewEnabled,
  inert,
}: {
  conversationViewStateKey?: string;
  effectiveConversationViewEnabled: boolean;
  inert: boolean;
}) {
  const historySearchStateKey = JSON.stringify([
    conversationViewStateKey,
    effectiveConversationViewEnabled,
  ]);
  const [storedHistorySearchWindow, setHistorySearchWindow] =
    useState<HistorySearchWindow | null>(null);
  const historySearchWindow =
    storedHistorySearchWindow?.stateKey === historySearchStateKey
      ? storedHistorySearchWindow
      : null;
  const clearHistorySearchWindow = useCallback(() => {
    setHistorySearchWindow(null);
  }, []);
  const hydrateHistorySearchPage = useCallback(
    (cursor: string, page: GetSessionResult) => {
      const pageMessageIds = new Set(
        page.messages.flatMap((message) =>
          [message.uuid, message.id].filter(
            (id): id is string => typeof id === "string" && id.length > 0,
          ),
        ),
      );
      const pageDisplayObjects =
        page.session.transcriptDisplayObjects?.filter((object) =>
          object.placementAfterMessageId === ""
            ? page.pagination?.hasOlderMessages === false
            : pageMessageIds.has(object.placementAfterMessageId),
        ) ?? [];
      setHistorySearchWindow({
        cursor,
        messages: page.messages,
        stateKey: historySearchStateKey,
        transcriptDisplayObjects: pageDisplayObjects,
      });
    },
    [historySearchStateKey],
  );
  useLayoutEffect(() => {
    if (
      inert ||
      (storedHistorySearchWindow &&
        storedHistorySearchWindow.stateKey !== historySearchStateKey)
    ) {
      clearHistorySearchWindow();
    }
  }, [
    clearHistorySearchWindow,
    historySearchStateKey,
    inert,
    storedHistorySearchWindow,
  ]);

  return {
    clearHistorySearchWindow,
    historySearchStateKey,
    historySearchWindow,
    hydrateHistorySearchPage,
  };
}
