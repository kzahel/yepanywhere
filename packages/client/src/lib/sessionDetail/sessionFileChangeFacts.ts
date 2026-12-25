import type { IncrementalFetchTrigger } from "../../hooks/useSessionMessages";
import type { SessionWatchChangeEvent } from "../../hooks/useSessionWatchStream";
import type { FileChangeEvent } from "../activityBus";

const FILE_CHANGE_FACT_DEDUPE_MS = 1000;

interface SessionFileChangeFact {
  path?: string;
  mtimeMs?: number;
  size?: number;
}

export type SessionFileChangeRoute =
  | "broad-file-watch"
  | "focused-session-watch";

function getSessionFileChangeFactKey(
  event: SessionFileChangeFact,
): string | null {
  if (
    typeof event.path !== "string" ||
    typeof event.mtimeMs !== "number" ||
    !Number.isFinite(event.mtimeMs) ||
    typeof event.size !== "number" ||
    !Number.isFinite(event.size)
  ) {
    return null;
  }
  return `${event.path}\0${event.mtimeMs}\0${event.size}`;
}

export function buildSessionFileChangePerfDetail(
  route: SessionFileChangeRoute,
  event: FileChangeEvent | SessionWatchChangeEvent,
): IncrementalFetchTrigger {
  return {
    route,
    path: event.path,
    mtimeMs: event.mtimeMs,
    size: event.size,
    eventTimestamp: event.timestamp,
    ...(event.type === "session-watch-change" && {
      eventSource: event.source,
      changeVersion: event.changeVersion,
      sourceObservedAt: event.sourceObservedAt,
    }),
  };
}

export type RecentSessionFileFacts = Map<
  string,
  { recordedAtMs: number; route: SessionFileChangeRoute }
>;

/**
 * Records one observed file version, and says whether the other watch route
 * already reported it within the dedupe window.
 */
export function recordSessionFileChangeFact(
  recentFacts: RecentSessionFileFacts,
  event: SessionFileChangeFact,
  route: SessionFileChangeRoute,
): boolean {
  const key = getSessionFileChangeFactKey(event);
  if (!key) return false;

  const observedAtMs = Date.now();
  for (const [candidate, fact] of recentFacts) {
    if (observedAtMs - fact.recordedAtMs > FILE_CHANGE_FACT_DEDUPE_MS) {
      recentFacts.delete(candidate);
    }
  }
  const previousFact = recentFacts.get(key);
  recentFacts.set(key, { recordedAtMs: observedAtMs, route });
  return (
    previousFact !== undefined &&
    previousFact.route !== route &&
    observedAtMs - previousFact.recordedAtMs <= FILE_CHANGE_FACT_DEDUPE_MS
  );
}
