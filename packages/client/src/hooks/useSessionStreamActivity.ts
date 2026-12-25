import type { SessionLivenessSnapshot } from "@yep-anywhere/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { advanceStreamLiveness } from "../lib/sessionDetail/streamLiveness";
import type { StreamProgressSource } from "../lib/visibleStreamProgress";

const STREAM_ACTIVITY_TOKEN_UPDATE_MS = 500;
const STREAM_LIVENESS_UPDATE_MS = 500;

/**
 * When the live stream last delivered something, and the liveness snapshot
 * that visible progress advances. Token-rate updates of both are coalesced.
 */
export function useSessionStreamActivity({
  noteLifecycleObservation,
}: {
  /** Must be stable. */
  noteLifecycleObservation: () => void;
}) {
  // Track last stream activity timestamp for engagement tracking
  // This includes both main session and subagent messages, so we can properly
  // mark sessions as "seen" even when subagent content arrives (which doesn't
  // update the parent session file's mtime until completion)
  const [lastStreamActivityAt, setLastStreamActivityAt] = useState<
    string | null
  >(null);
  const streamActivityRef = useRef<{
    lastUpdateMs: number;
    pendingIso: string | null;
    timer: ReturnType<typeof setTimeout> | null;
  }>({
    lastUpdateMs: Number.NEGATIVE_INFINITY,
    pendingIso: null,
    timer: null,
  });
  const streamProgressLivenessRef = useRef<{
    lastUpdateMs: number;
    pending: { atMs: number; source: StreamProgressSource } | null;
    timer: ReturnType<typeof setTimeout> | null;
  }>({
    lastUpdateMs: Number.NEGATIVE_INFINITY,
    pending: null,
    timer: null,
  });
  const [sessionLiveness, setSessionLiveness] =
    useState<SessionLivenessSnapshot | null>(null);

  const noteStreamActivity = useCallback((immediate = false) => {
    const nowMs = Date.now();
    const iso = new Date(nowMs).toISOString();
    const ref = streamActivityRef.current;
    const elapsedMs = nowMs - ref.lastUpdateMs;

    if (immediate || elapsedMs >= STREAM_ACTIVITY_TOKEN_UPDATE_MS) {
      if (ref.timer) {
        clearTimeout(ref.timer);
        ref.timer = null;
      }
      ref.pendingIso = null;
      ref.lastUpdateMs = nowMs;
      setLastStreamActivityAt(iso);
      return;
    }

    ref.pendingIso = iso;
    if (!ref.timer) {
      ref.timer = setTimeout(() => {
        const pendingIso = ref.pendingIso;
        ref.pendingIso = null;
        ref.timer = null;
        ref.lastUpdateMs = Date.now();
        if (pendingIso) {
          setLastStreamActivityAt(pendingIso);
        }
      }, STREAM_ACTIVITY_TOKEN_UPDATE_MS - elapsedMs);
    }
  }, []);

  const publishStreamProgressLiveness = useCallback(
    (atMs: number, source: StreamProgressSource) => {
      streamProgressLivenessRef.current.lastUpdateMs = Date.now();
      setSessionLiveness((previous) =>
        advanceStreamLiveness(previous, atMs, source),
      );
    },
    [],
  );

  const noteStreamProgressLiveness = useCallback(
    (source: StreamProgressSource) => {
      noteLifecycleObservation();
      const atMs = Date.now();
      const ref = streamProgressLivenessRef.current;
      const elapsedMs = atMs - ref.lastUpdateMs;
      if (elapsedMs < 0 || elapsedMs >= STREAM_LIVENESS_UPDATE_MS) {
        if (ref.timer) {
          clearTimeout(ref.timer);
          ref.timer = null;
        }
        ref.pending = null;
        publishStreamProgressLiveness(atMs, source);
        return;
      }

      // Keep the last visible update even if the stream stops before the next slot.
      ref.pending = { atMs, source };
      if (!ref.timer) {
        ref.timer = setTimeout(() => {
          const pending = ref.pending;
          ref.pending = null;
          ref.timer = null;
          if (pending) {
            publishStreamProgressLiveness(pending.atMs, pending.source);
          }
        }, STREAM_LIVENESS_UPDATE_MS - elapsedMs);
      }
    },
    [noteLifecycleObservation, publishStreamProgressLiveness],
  );

  useEffect(() => {
    return () => {
      const activityTimer = streamActivityRef.current.timer;
      if (activityTimer) {
        clearTimeout(activityTimer);
      }
      const livenessTimer = streamProgressLivenessRef.current.timer;
      if (livenessTimer) {
        clearTimeout(livenessTimer);
      }
    };
  }, []);

  return {
    lastStreamActivityAt,
    noteStreamActivity,
    noteStreamProgressLiveness,
    sessionLiveness,
    setSessionLiveness,
  };
}
