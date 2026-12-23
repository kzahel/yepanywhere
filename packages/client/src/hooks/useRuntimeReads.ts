import { type Dispatch, type SetStateAction, useCallback, useRef } from "react";
import { ownershipAfterFailedRead } from "../lib/liveProviderChildren";
import { noteReceived, receivedAt } from "../lib/receivedAt";
import type { OnSessionRead } from "../lib/sessionDetail/reportedReads";
import { mergeSessionMetadataRefresh } from "../lib/sessionDetail/sessionMetadataRefresh";
import type { SessionMetadata, SessionStatus } from "../types";

interface RuntimeSnapshotToken {
  projectId: string;
  sessionId: string;
  generation: number;
  lifecycleObservationRevision: number;
  askedAt: number;
}

/** Whether a read asked at `askedAt` can end a doubt about the process. */
function settles(status: SessionStatus, askedAt: number): boolean {
  return (
    status.owner === "none" &&
    status.unconfirmed === true &&
    askedAt >= (receivedAt(status) ?? 0)
  );
}

/**
 * Which reads may say who owns the session's process, against what arrived
 * live meanwhile.
 *
 * A runtime snapshot publishes lifecycle fields only if no live observation
 * arrived after it started; overlapping snapshots are latest-started-wins.
 * While the ownership is unconfirmed, any read asked since then settles it.
 */
export function useRuntimeReads({
  projectId,
  sessionId,
  status,
  setStatus,
  onNoProcess,
}: {
  projectId: string;
  sessionId: string;
  status: SessionStatus;
  setStatus: Dispatch<SetStateAction<SessionStatus>>;
  /** Clears what only a running process has; must be stable. */
  onNoProcess: () => void;
}) {
  const revisionRef = useRef(0);
  const generationRef = useRef(0);
  const identityRef = useRef({ projectId, sessionId });
  identityRef.current = { projectId, sessionId };
  const statusRef = useRef(status);
  statusRef.current = status;
  // The stream broke, and nothing has said since what became of the process.
  const streamFailedRef = useRef(false);
  /** Set by the caller, whose session store is made with these callbacks. */
  const updateSessionRef = useRef<
    | ((
        update: (prev: SessionMetadata | null) => SessionMetadata | null,
      ) => void)
    | null
  >(null);
  const askedAtRef = useRef(new WeakMap<SessionStatus, number>());

  const noteLifecycleObservation = useCallback(() => {
    revisionRef.current += 1;
    streamFailedRef.current = false;
  }, []);

  const beginRuntimeSnapshot = useCallback((): RuntimeSnapshotToken => {
    generationRef.current += 1;
    return {
      projectId,
      sessionId,
      generation: generationRef.current,
      lifecycleObservationRevision: revisionRef.current,
      askedAt: Date.now(),
    };
  }, [projectId, sessionId]);

  const isRuntimeSnapshotCurrent = useCallback(
    (token: RuntimeSnapshotToken): boolean =>
      token.projectId === identityRef.current.projectId &&
      token.sessionId === identityRef.current.sessionId &&
      token.generation === generationRef.current &&
      token.lifecycleObservationRevision === revisionRef.current,
    [],
  );

  const settleOwnership = useCallback<OnSessionRead>(
    ({ ownership, session }, askedAt) => {
      // Reads run through here first, so a throw would lose the whole reply.
      if (!ownership) return;
      askedAtRef.current.set(ownership, askedAt);
      const { current } = identityRef;
      if (current.projectId !== projectId || current.sessionId !== sessionId)
        return;
      if (!settles(statusRef.current, askedAt)) return;
      updateSessionRef.current?.((prev) =>
        mergeSessionMetadataRefresh(prev, session ?? {}),
      );
      noteReceived(ownership, askedAt);
      setStatus((prev) => (settles(prev, askedAt) ? ownership : prev));
      if (ownership.owner === "none") onNoProcess();
    },
    [projectId, sessionId, setStatus, onNoProcess],
  );

  /** The ownership after an initial load, whose reply `settleOwnership` had. */
  const ownershipAfterLoad = useCallback(
    (prev: SessionStatus, loaded: SessionStatus): SessionStatus => {
      // An owned status that navigation supplied changes only by live events:
      // the read can predate the process, and would disconnect its stream.
      if (prev.owner === "self" && loaded.owner !== "self") return prev;
      const askedAt = askedAtRef.current.get(loaded) ?? Infinity;
      return askedAt < (receivedAt(prev) ?? 0) ? prev : loaded;
    },
    [],
  );

  const noteStreamFailed = useCallback(() => {
    streamFailedRef.current = true;
  }, []);

  /** A snapshot that failed. Only a broken stream makes that a doubt. */
  const noteSnapshotFailed = useCallback(
    (token: RuntimeSnapshotToken, error: unknown) => {
      if (!isRuntimeSnapshotCurrent(token) || !streamFailedRef.current) return;
      streamFailedRef.current = false;
      setStatus((prev) => ownershipAfterFailedRead(prev, error));
      onNoProcess();
    },
    [isRuntimeSnapshotCurrent, setStatus, onNoProcess],
  );

  return {
    updateSessionRef,
    noteLifecycleObservation,
    beginRuntimeSnapshot,
    isRuntimeSnapshotCurrent,
    settleOwnership,
    ownershipAfterLoad,
    noteStreamFailed,
    noteSnapshotFailed,
  };
}
