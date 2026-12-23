import {
  type Dispatch,
  type SetStateAction,
  useCallback,
  useRef,
  useState,
} from "react";
import { ownershipAfterFailedRead } from "../lib/liveProviderChildren";
import { nextInstant, noteReceived, receivedAt } from "../lib/receivedAt";
import type { OnSessionRead } from "../lib/sessionDetail/reportedReads";
import { mergeSessionMetadataRefresh } from "../lib/sessionDetail/sessionMetadataRefresh";
import type { SessionMetadata, SessionStatus } from "../types";

interface RuntimeSnapshotToken {
  projectId: string;
  sessionId: string;
  askedAt: number;
}

/**
 * The session's ownership, and which reads may change it.
 *
 * Ownership rests on the newest evidence: a live word counts from its arrival,
 * a read from its start. A read that began before that evidence changes
 * nothing, in whatever order the answers arrive. News of what a process does
 * is evidence that there is one, so it outdates only a read that says `none`.
 *
 * A runtime snapshot carries that news itself: any newer word outdates it, and
 * so does a later snapshot. Any other session read decides only while the
 * session has no process as far as a read or an `unconfirmed` report can tell.
 *
 * The state is kept here as well as in React, so that two answers in one tick
 * are judged by each other and not by the last render.
 */
export function useRuntimeReads({
  projectId,
  sessionId,
  initialStatus,
  onNoProcess,
}: {
  projectId: string;
  sessionId: string;
  initialStatus: SessionStatus | undefined;
  /** Clears what only a running process has; must be stable. */
  onNoProcess: () => void;
}) {
  const [status, setRenderedStatus] = useState<SessionStatus>(
    initialStatus ?? { owner: "none" },
  );
  const statusRef = useRef(status);
  const evidenceRef = useRef({ at: 0, isRead: false });
  const lifecycleAtRef = useRef(0);
  const latestSnapshotRef = useRef(0);
  const identityRef = useRef({ projectId, sessionId });
  identityRef.current = { projectId, sessionId };
  // The stream broke, and nothing has said since what became of the process.
  const streamFailedRef = useRef(false);
  /** Set by the caller, whose session store is made with these callbacks. */
  const updateSessionRef = useRef<
    | ((
        update: (prev: SessionMetadata | null) => SessionMetadata | null,
      ) => void)
    | null
  >(null);

  const publish = useCallback((next: SessionStatus) => {
    statusRef.current = next;
    setRenderedStatus(next);
  }, []);

  /** A live word on ownership, or a patch of its fields. */
  const setStatus = useCallback<Dispatch<SetStateAction<SessionStatus>>>(
    (update) => {
      if (typeof update === "function") {
        publish(update(statusRef.current));
        return;
      }
      evidenceRef.current = { at: nextInstant(), isRead: false };
      publish(update);
    },
    [publish],
  );

  const noteLifecycleObservation = useCallback(() => {
    lifecycleAtRef.current = nextInstant();
    streamFailedRef.current = false;
  }, []);

  /** For what this client did or saw of the process itself. */
  const setObservedStatus = useCallback<typeof setStatus>(
    (update) => {
      noteLifecycleObservation();
      setStatus(update);
    },
    [noteLifecycleObservation, setStatus],
  );

  /** Whether nothing newer than a read speaks against its answer. */
  const isNews = useCallback(
    (ownership: SessionStatus, askedAt: number): boolean =>
      askedAt >= evidenceRef.current.at &&
      (ownership.owner !== "none" || askedAt >= lifecycleAtRef.current),
    [],
  );

  const publishRead = useCallback(
    (ownership: SessionStatus, askedAt: number) => {
      evidenceRef.current = { at: askedAt, isRead: true };
      publish(ownership);
      if (ownership.owner === "none") onNoProcess();
    },
    [publish, onNoProcess],
  );

  const beginRuntimeSnapshot = useCallback((): RuntimeSnapshotToken => {
    const askedAt = nextInstant();
    latestSnapshotRef.current = askedAt;
    return { projectId, sessionId, askedAt };
  }, [projectId, sessionId]);

  const isRuntimeSnapshotCurrent = useCallback(
    (token: RuntimeSnapshotToken): boolean =>
      token.projectId === identityRef.current.projectId &&
      token.sessionId === identityRef.current.sessionId &&
      token.askedAt === latestSnapshotRef.current &&
      token.askedAt >= lifecycleAtRef.current &&
      token.askedAt >= evidenceRef.current.at,
    [],
  );

  /** Any session read that is not a runtime snapshot. */
  const settleOwnership = useCallback<OnSessionRead>(
    ({ ownership, session }, askedAt) => {
      // Reads run through here first, so a throw would lose the whole reply.
      if (!ownership) return;
      noteReceived(ownership, askedAt);
      const { current } = identityRef;
      if (current.projectId !== projectId || current.sessionId !== sessionId)
        return;
      const held = statusRef.current;
      if (
        !isNews(ownership, askedAt) ||
        held.owner !== "none" ||
        !(held.unconfirmed || evidenceRef.current.isRead)
      )
        return;
      updateSessionRef.current?.((prev) =>
        mergeSessionMetadataRefresh(prev, session ?? {}),
      );
      publishRead(ownership, askedAt);
    },
    [projectId, sessionId, isNews, publishRead],
  );

  /** The ownership after an initial load, whose reply `settleOwnership` had. */
  const settleLoad = useCallback(
    (loaded: SessionStatus) => {
      // An owned status that navigation supplied changes only by live events:
      // the read can predate the process, and would disconnect its stream.
      if (statusRef.current.owner === "self" && loaded.owner !== "self") return;
      const askedAt = receivedAt(loaded) ?? nextInstant();
      if (!isNews(loaded, askedAt)) return;
      evidenceRef.current = { at: askedAt, isRead: true };
      publish(loaded);
    },
    [isNews, publish],
  );

  const noteStreamFailed = useCallback(() => {
    streamFailedRef.current = true;
  }, []);

  /** A snapshot that failed. Only a broken stream makes that a doubt. */
  const noteSnapshotFailed = useCallback(
    (token: RuntimeSnapshotToken, error: unknown) => {
      if (!isRuntimeSnapshotCurrent(token) || !streamFailedRef.current) return;
      streamFailedRef.current = false;
      if (statusRef.current.owner === "self")
        publishRead(ownershipAfterFailedRead(error), token.askedAt);
    },
    [isRuntimeSnapshotCurrent, publishRead],
  );

  return {
    status,
    setStatus,
    setObservedStatus,
    updateSessionRef,
    noteLifecycleObservation,
    beginRuntimeSnapshot,
    isRuntimeSnapshotCurrent,
    publishRead,
    settleOwnership,
    settleLoad,
    noteStreamFailed,
    noteSnapshotFailed,
  };
}
