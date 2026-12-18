import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { activityBus } from "../lib/activityBus";
import type { AgentSession } from "../types";
import { useDocumentVisible } from "./useDocumentVisible";

export interface ProviderChildSessionContentState {
  content: AgentSession | null;
  /** Set only while nothing has loaded; a failed refresh keeps the transcript. */
  error: string | null;
  loading: boolean;
}

function isLiveStatus(status: AgentSession["status"] | undefined): boolean {
  return status === "running" || status === "pending";
}

/**
 * Loads a provider child transcript through the existing agent-session GET and
 * keeps it current while the child is live.
 *
 * Freshness is event-driven: while the child reports running or pending, a
 * change to its native file, the parent's process or session state, a stream
 * reconnect, or a newer child summary timestamp requests one reload. Requests
 * coalesce into at most one in-flight read plus one follow-up, wait while the
 * tab is hidden, and stop entirely once the child settles. No timer is owned.
 *
 * Callers key the owning component by the child identity, so a different
 * child starts from an empty state rather than showing the previous one.
 */
export function useProviderChildSessionContent({
  projectId,
  sessionId,
  agentId,
  childUpdatedAt,
  notFoundMessage,
}: {
  projectId: string;
  sessionId: string;
  agentId: string;
  /** The parent's summary timestamp for this child, when known. */
  childUpdatedAt?: string;
  notFoundMessage: string;
}): ProviderChildSessionContentState {
  const [state, setState] = useState<ProviderChildSessionContentState>({
    content: null,
    error: null,
    loading: true,
  });
  const [readGeneration, setReadGeneration] = useState(0);
  const visible = useDocumentVisible();
  const inFlightRef = useRef(false);
  const dirtyRef = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const notFoundRef = useRef(notFoundMessage);
  notFoundRef.current = notFoundMessage;

  const flush = useCallback(() => {
    if (!dirtyRef.current || inFlightRef.current || !visibleRef.current) {
      return;
    }
    dirtyRef.current = false;
    setReadGeneration((generation) => generation + 1);
  }, []);

  const requestRefresh = useCallback(() => {
    dirtyRef.current = true;
    flush();
  }, [flush]);

  // `readGeneration` is the request that this effect performs.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each generation is one read
  useEffect(() => {
    let cancelled = false;
    inFlightRef.current = true;
    void api
      .getAgentSession(projectId, sessionId, agentId)
      .then((content) => {
        if (!cancelled) setState({ content, error: null, loading: false });
      })
      .catch((loadError: unknown) => {
        if (cancelled) return;
        setState((current) =>
          current.content
            ? { ...current, loading: false }
            : {
                content: null,
                loading: false,
                error:
                  loadError instanceof Error && loadError.message
                    ? loadError.message
                    : notFoundRef.current,
              },
        );
      })
      .finally(() => {
        if (cancelled) return;
        inFlightRef.current = false;
        flush();
      });
    return () => {
      cancelled = true;
      inFlightRef.current = false;
    };
  }, [agentId, flush, projectId, readGeneration, sessionId]);

  useEffect(() => {
    if (visible) flush();
  }, [flush, visible]);

  // Watch while live OR while recovering from an initial load error (e.g. a
  // Codex rollout not yet flushed when the user opened the child route).
  const watchForUpdates =
    isLiveStatus(state.content?.status) ||
    (state.content === null && state.error !== null);

  useEffect(() => {
    if (!watchForUpdates) return;
    const forParent = (event: { sessionId: string }) => {
      if (event.sessionId === sessionId) requestRefresh();
    };
    const unsubscribers = [
      activityBus.on("file-change", (event) => {
        if (
          (event.fileType === "agent-session" ||
            event.fileType === "session") &&
          (event.path.includes(agentId) || event.relativePath.includes(agentId))
        ) {
          requestRefresh();
        }
      }),
      activityBus.on("process-state-changed", forParent),
      activityBus.on("session-updated", forParent),
      activityBus.on("reconnect", requestRefresh),
      activityBus.on("refresh", requestRefresh),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [agentId, requestRefresh, sessionId, watchForUpdates]);

  const seenChildUpdatedAtRef = useRef(childUpdatedAt);
  useEffect(() => {
    if (seenChildUpdatedAtRef.current === childUpdatedAt) return;
    seenChildUpdatedAtRef.current = childUpdatedAt;
    if (watchForUpdates) requestRefresh();
  }, [childUpdatedAt, requestRefresh, watchForUpdates]);

  return state;
}
