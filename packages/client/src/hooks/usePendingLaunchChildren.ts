import { useEffect, useRef } from "react";
import { api } from "../api/client";
import { findPendingTasks } from "../lib/pendingTasks";
import type { Message, SessionMetadata } from "../types";

/**
 * After a load, ask once which child each unanswered launch started. Only a
 * launch that no child summary names needs this: OpenCode's summaries carry no
 * launch call, so without it the running child could not be opened.
 */
export function usePendingLaunchChildren({
  projectId,
  sessionId,
  messages,
  providerChildren,
  ready,
  registerToolUseAgent,
}: {
  projectId: string;
  sessionId: string;
  messages: Message[];
  providerChildren: SessionMetadata["providerChildren"];
  /** False while the transcript loads or the view is parked. */
  ready: boolean;
  registerToolUseAgent: (toolUseId: string, agentId: string) => void;
}): void {
  const askedForRef = useRef<string | null>(null);
  useEffect(() => {
    if (!ready || messages.length === 0 || askedForRef.current === sessionId)
      return;
    askedForRef.current = sessionId;
    const named = new Set(providerChildren?.map((child) => child.toolUseId));
    if (findPendingTasks(messages).every((task) => named.has(task.toolUseId)))
      return;
    void api
      .getAgentMappings(projectId, sessionId)
      .then(({ mappings }) => {
        for (const { toolUseId, agentId } of mappings)
          registerToolUseAgent(toolUseId, agentId);
      })
      // The row then has no Open until the call answers.
      .catch(() => {});
  }, [
    messages,
    projectId,
    providerChildren,
    ready,
    registerToolUseAgent,
    sessionId,
  ]);
}
