import { useEffect, useRef } from "react";
import { api } from "../api/client";
import { findUnmatchedLaunches } from "../lib/unmatchedLaunches";
import type { Message, SessionMetadata } from "../types";

/**
 * Ask the server which child each unmatched launch started. OpenCode needs
 * this, since its child summaries name no launch call; for Codex it answers
 * before the summary does.
 *
 * It asks once after a load, and again only when something changed that can
 * change the answer: an unmatched launch ended, or a child appeared that no
 * call claims. An empty, early or failed answer waits for the next change.
 */
export function useUnmatchedLaunchChildren({
  projectId,
  sessionId,
  messages,
  providerChildren,
  childIdByCall,
  ready,
  registerToolUseAgent,
}: {
  projectId: string;
  sessionId: string;
  messages: Message[];
  providerChildren: SessionMetadata["providerChildren"];
  /** The matches found so far. */
  childIdByCall: ReadonlyMap<string, string>;
  /** False while the transcript loads or the view is parked. */
  ready: boolean;
  registerToolUseAgent: (toolUseId: string, agentId: string) => void;
}): void {
  const askedRef = useRef<string | null>(null);
  const endedRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    if (!ready || messages.length === 0) return;
    const summarized = new Set(providerChildren?.map((c) => c.toolUseId));
    const unmatched = findUnmatchedLaunches(
      messages,
      (id) => summarized.has(id) || childIdByCall.has(id),
    );
    const matchedChildren = new Set(childIdByCall.values());
    const unclaimed = (providerChildren ?? [])
      .filter((child) => !child.toolUseId && !matchedChildren.has(child.id))
      .map((child) => child.id)
      .sort();
    const afterLoad = askedRef.current === null;
    const key = JSON.stringify([unmatched, unclaimed]);
    if (askedRef.current === key) return;
    askedRef.current = key;
    const ended = unmatched.flatMap((l) => (l.answered ? [l.toolUseId] : []));
    const newlyEnded = ended.some((id) => !endedRef.current.has(id));
    endedRef.current = new Set(ended);
    if (
      unmatched.length === 0 ||
      !(afterLoad || newlyEnded || unclaimed.length > 0)
    )
      return;
    void api
      .getAgentMappings(projectId, sessionId)
      .then(({ mappings }) => {
        for (const { toolUseId, agentId } of mappings)
          registerToolUseAgent(toolUseId, agentId);
      })
      // The row has no Open until then.
      .catch(() => {});
  }, [
    childIdByCall,
    messages,
    projectId,
    providerChildren,
    ready,
    registerToolUseAgent,
    sessionId,
  ]);
}
