import { useCallback, useEffect, useMemo, useState } from "react";
import type { ClientSummarySourceKey } from "../lib/clientSourceIdentity";
import type { SessionActivityUiState } from "../lib/sessionActivityUi";
import { createPendingElsewhereDismissKey } from "../lib/sessionUiStorageKeys";
import type { useSession } from "./useSession";

/**
 * The warning that another program holds this session's unanswered tool
 * call, with its per-call dismissal kept in this browser.
 */
export function usePendingElsewhereWarning({
  live: { status, actualSessionId },
  clientSummarySourceKey,
  sessionActivityUi,
}: {
  live: Pick<ReturnType<typeof useSession>, "status" | "actualSessionId">;
  clientSummarySourceKey: ClientSummarySourceKey;
  sessionActivityUi: SessionActivityUiState;
}) {
  const [pendingElsewhereDismissedToolId, setPendingElsewhereDismissedToolId] =
    useState<string | null>(null);
  // Detect if session has pending tool calls without results
  // This can happen when the session is unowned but was active in another process (VS Code, CLI)
  // that is waiting for user input (tool approval, question answer)
  const pendingToolCall = sessionActivityUi.pendingToolCallInLatestTurn;
  const hasPendingToolCalls =
    status.owner === "none" && pendingToolCall != null;
  // Dismissal is keyed to the specific pending tool_use, so a *different* call
  // going pending later re-arms the banner instead of staying muted all session.
  const pendingElsewhereDismissed =
    pendingToolCall != null &&
    pendingElsewhereDismissedToolId === pendingToolCall.id;
  const pendingElsewhereDismissKey = useMemo(
    () =>
      createPendingElsewhereDismissKey(clientSummarySourceKey, actualSessionId),
    [actualSessionId, clientSummarySourceKey],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    setPendingElsewhereDismissedToolId(
      window.localStorage.getItem(pendingElsewhereDismissKey),
    );
  }, [pendingElsewhereDismissKey]);

  const handleDismissPendingElsewhereWarning = useCallback(() => {
    if (!pendingToolCall) return;
    const dismissedId = pendingToolCall.id;
    setPendingElsewhereDismissedToolId(dismissedId);
    if (typeof window !== "undefined") {
      window.localStorage.setItem(pendingElsewhereDismissKey, dismissedId);
    }
  }, [pendingElsewhereDismissKey, pendingToolCall]);

  const handleRestorePendingElsewhereWarning = useCallback(() => {
    setPendingElsewhereDismissedToolId(null);
    if (typeof window !== "undefined") {
      window.localStorage.removeItem(pendingElsewhereDismissKey);
    }
  }, [pendingElsewhereDismissKey]);

  return {
    pendingToolCall,
    hasPendingToolCalls,
    pendingElsewhereDismissed,
    handleDismissPendingElsewhereWarning,
    handleRestorePendingElsewhereWarning,
  };
}
