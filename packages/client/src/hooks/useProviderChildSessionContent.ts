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

/** The child's last records can reach its file after its reported end. */
const SETTLED_REREAD_MS = 3_000;
/** Just past the server's window for an unfinished, unreported child. */
const QUIET_REREAD_MS = 3 * 60_000 + 5_000;

function isLiveStatus(status: AgentSession["status"] | undefined): boolean {
  return status === "running" || status === "pending";
}

/**
 * Loads a provider child transcript through the existing agent-session GET and
 * keeps it current while the child is live.
 *
 * Freshness is event-driven: while the child reports running or pending, a
 * change to its native file, the parent's process, provider work or session
 * state, a stream reconnect, or a newer child summary timestamp requests one
 * reload. Requests coalesce into at most one in-flight read plus one
 * follow-up, wait while the tab is hidden, and stop once the child settles.
 * A settled child can get another turn: its summary then reports it running,
 * or newer activity, which resumes all of this until a read that began after
 * that report succeeds and says otherwise.
 *
 * Two endings cause no event: records written after a child settled, and an
 * unreported child going quiet. Each gets one delayed read, which does not
 * repeat until an event has requested another.
 *
 * Callers key the owning component by the child identity, so a different
 * child starts from an empty state rather than showing the previous one.
 */
export function useProviderChildSessionContent({
  projectId,
  sessionId,
  agentId,
  childUpdatedAt,
  childRunning,
  notFoundMessage,
}: {
  projectId: string;
  sessionId: string;
  agentId: string;
  /** The parent's summary timestamp for this child, when known. */
  childUpdatedAt?: string;
  /** Whether that summary carries a live report that the child is running. */
  childRunning: boolean;
  notFoundMessage: string;
}): ProviderChildSessionContentState {
  const [state, setState] = useState<ProviderChildSessionContentState>({
    content: null,
    error: null,
    loading: true,
  });
  const [readGeneration, setReadGeneration] = useState(0);
  // Reports of another turn: how many came, and how many a read has answered.
  const [resumes, setResumes] = useState({ reported: 0, answered: 0 });
  const reportedRef = useRef(0);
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

  // The delayed read already made since the last event.
  const delayedReadRef = useRef<"quiet" | "settled" | null>(null);
  const refreshOnEvent = useCallback(() => {
    delayedReadRef.current = null;
    requestRefresh();
  }, [requestRefresh]);

  // `readGeneration` is the request that this effect performs.
  // biome-ignore lint/correctness/useExhaustiveDependencies: each generation is one read
  useEffect(() => {
    let cancelled = false;
    inFlightRef.current = true;
    const answers = reportedRef.current;
    void api
      .getAgentSession(projectId, sessionId, agentId)
      .then((content) => {
        if (cancelled) return;
        setState({ content, error: null, loading: false });
        setResumes((current) =>
          current.answered === answers
            ? current
            : { ...current, answered: answers },
        );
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

  // Watch while live, and until content arrives: a change can land during the
  // first read, or follow its failure (a Codex rollout not yet flushed).
  const watchForUpdates =
    state.content === null ||
    isLiveStatus(state.content.status) ||
    resumes.answered < resumes.reported;

  useEffect(() => {
    if (!state.content) return;
    const kind = isLiveStatus(state.content.status) ? "quiet" : "settled";
    if (delayedReadRef.current === kind) return;
    const timer = setTimeout(
      () => {
        delayedReadRef.current = kind;
        requestRefresh();
      },
      kind === "quiet" ? QUIET_REREAD_MS : SETTLED_REREAD_MS,
    );
    return () => clearTimeout(timer);
  }, [requestRefresh, state.content]);

  useEffect(() => {
    if (!watchForUpdates) return;
    const forParent = (event: { sessionId: string }) => {
      if (event.sessionId === sessionId) refreshOnEvent();
    };
    const unsubscribers = [
      activityBus.on("file-change", (event) => {
        if (
          (event.fileType === "agent-session" ||
            event.fileType === "session") &&
          (event.path.includes(agentId) || event.relativePath.includes(agentId))
        ) {
          refreshOnEvent();
        }
      }),
      activityBus.on("process-state-changed", forParent),
      activityBus.on("session-provider-phase-changed", forParent),
      activityBus.on("session-status-changed", forParent),
      activityBus.on("session-updated", forParent),
      activityBus.on("reconnect", refreshOnEvent),
      activityBus.on("refresh", refreshOnEvent),
    ];
    return () => {
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [agentId, refreshOnEvent, sessionId, watchForUpdates]);

  // The one signal that a settled page still follows. The first summary says
  // nothing new about a transcript that was already read to its end.
  const seenChildRef = useRef({ updatedAt: childUpdatedAt, childRunning });
  useEffect(() => {
    const seen = seenChildRef.current;
    const resumed = childRunning && !seen.childRunning;
    const newer =
      childUpdatedAt !== undefined &&
      (seen.updatedAt === undefined
        ? watchForUpdates
        : childUpdatedAt > seen.updatedAt);
    seenChildRef.current = {
      updatedAt: newer ? childUpdatedAt : (seen.updatedAt ?? childUpdatedAt),
      childRunning,
    };
    if (!resumed && !newer) return;
    reportedRef.current += 1;
    const reported = reportedRef.current;
    setResumes((current) => ({ ...current, reported }));
    refreshOnEvent();
  }, [childUpdatedAt, childRunning, refreshOnEvent, watchForUpdates]);

  return state;
}
