import {
  DEFAULT_RECAP_AFTER_SECONDS,
  normalizeRecapAfterSeconds,
  type RecapMode,
} from "@yep-anywhere/shared";
import { useEffect, useRef } from "react";
import { api } from "../api/client";
import type { SessionStatus } from "../types";

// Background "away recap" scheduling. A session is "away" when its tab is
// hidden or the user navigated away from its view -- equivalent conditions.
// After the session's configured away threshold elapses while still away, we
// request a recap in the background rather than on return: recap generation has
// ~10s latency, so on-return would stall the view. Timers are module-level so
// they survive this hook unmounting on navigation. We gate on a live processId:
// with no YA-owned process there is nothing to recap and we avoid the cost. (A
// live processId is only a weak proxy for the provider context still being
// warm, but it is the cheap, simple guard.)
const awayRecapTimers = new Map<string, ReturnType<typeof setTimeout>>();

function scheduleAwayRecap(
  projectId: string,
  sessionId: string,
  awayThresholdMs: number,
): void {
  // One away period -> one timer; keep the original "away since".
  if (awayRecapTimers.has(sessionId)) {
    return;
  }
  const awaySinceMs = Date.now();
  const timer = setTimeout(() => {
    awayRecapTimers.delete(sessionId);
    // Session-keyed so a process that died while we were away (e.g. a server
    // restart) can still be revived and recapped server-side.
    void api
      .requestSessionRecap(projectId, sessionId, awaySinceMs)
      .catch((error) => {
        console.warn("Failed to request recap:", error);
      });
  }, awayThresholdMs);
  awayRecapTimers.set(sessionId, timer);
}

function cancelAwayRecap(sessionId: string): void {
  const timer = awayRecapTimers.get(sessionId);
  if (timer !== undefined) {
    clearTimeout(timer);
    awayRecapTimers.delete(sessionId);
  }
}

// Test-only: clear any pending away-recap timers between tests.
export function __resetAwayRecapTimersForTest(): void {
  for (const timer of awayRecapTimers.values()) {
    clearTimeout(timer);
  }
  awayRecapTimers.clear();
}

// Whether an away-recap POST is worth sending for this session: only when a
// recap mode that can act is enabled. A live session recaps in any non-off
// mode; a cold (process-dead) session can only be revived+recapped in fork
// mode. `mode` is undefined until we have seen the session live this view, so
// a never-live (list-browsed) session never fires. See topics/fork-recap.md.
function awayRecapEnabled(
  mode: RecapMode | undefined,
  sessionIsLive: boolean,
): boolean {
  if (!mode || mode === "off") {
    return false;
  }
  return sessionIsLive || mode === "fork";
}

/**
 * Requests a recap in the background once the user has been away from this
 * session for its configured time. Returns the last known recap mode, which
 * the session stream also updates.
 */
export function useAwayRecap({
  projectId,
  sessionId,
  status,
}: {
  projectId: string;
  sessionId: string;
  status: SessionStatus;
}) {
  const recapAwayThresholdMs =
    normalizeRecapAfterSeconds(
      status.owner === "self"
        ? status.recapAfterSeconds
        : DEFAULT_RECAP_AFTER_SECONDS,
    ) * 1000;
  const recapAwayThresholdMsRef = useRef(recapAwayThresholdMs);
  recapAwayThresholdMsRef.current = recapAwayThresholdMs;
  // Last-known recap mode + liveness, kept in refs so the away trigger (fired
  // on hide/leave) can suppress the POST when recaps are off, and so the mode
  // learned while the process was live survives the owner->none flip when it
  // dies (e.g. a server restart).
  const liveRecapMode = status.owner === "self" ? status.recapMode : undefined;
  const recapModeRef = useRef<RecapMode | undefined>(liveRecapMode);
  if (liveRecapMode) {
    recapModeRef.current = liveRecapMode;
  }
  const sessionIsLiveRef = useRef(status.owner === "self");
  sessionIsLiveRef.current = status.owner === "self";

  // Tab visibility is one "away" signal: hiding schedules the background recap;
  // returning (visible) cancels it if it has not fired yet.
  useEffect(() => {
    if (typeof document === "undefined") {
      return;
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        // Arm only when a recap mode that can act is enabled (a cold fork-mode
        // session is revived + recapped server-side on fire); skip otherwise so
        // we do not POST for sessions with recaps off.
        if (awayRecapEnabled(recapModeRef.current, sessionIsLiveRef.current)) {
          scheduleAwayRecap(
            projectId,
            sessionId,
            recapAwayThresholdMsRef.current,
          );
        }
        return;
      }
      if (document.visibilityState === "visible") {
        cancelAwayRecap(sessionId);
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [sessionId, projectId]);

  // Navigating away from this session's view is the equivalent away signal:
  // being present (mounted with the tab visible) cancels any pending recap;
  // leaving (unmount or in-place session switch) schedules it. The cleanup
  // closure carries this render's projectId and sessionId, so an in-place
  // A->B switch schedules A against A's own session.
  useEffect(() => {
    if (
      typeof document === "undefined" ||
      document.visibilityState === "visible"
    ) {
      cancelAwayRecap(sessionId);
    }
    return () => {
      if (awayRecapEnabled(recapModeRef.current, sessionIsLiveRef.current)) {
        scheduleAwayRecap(
          projectId,
          sessionId,
          recapAwayThresholdMsRef.current,
        );
      }
    };
  }, [sessionId, projectId]);

  return recapModeRef;
}
