import { useMemo } from "react";
import { useEngagementTracking } from "./useEngagementTracking";
import type { useSession } from "./useSession";

/** Marks one session page's session as seen while the user is looking at it. */
export function useSessionEngagement({
  sessionId,
  live: { session, status, lastStreamActivityAt },
  isDomLingerParked,
}: {
  sessionId: string;
  live: Pick<
    ReturnType<typeof useSession>,
    "session" | "status" | "lastStreamActivityAt"
  >;
  isDomLingerParked: boolean;
}) {
  // Track user engagement to mark session as "seen"
  // Only enabled when not in external session (we own or it's idle)
  //
  // We use two timestamps:
  // - activityAt: max(file mtime, SSE activity) - triggers the mark-seen action
  // - updatedAt: file mtime only - the timestamp we record
  //
  // This separation prevents a race condition where SSE timestamps (client clock)
  // could be ahead of file mtime (server disk write time), causing sessions to
  // never become unread again after viewing.
  const sessionUpdatedAt = session?.updatedAt ?? null;
  const activityAt = useMemo(() => {
    if (!sessionUpdatedAt && !lastStreamActivityAt) return null;
    if (!sessionUpdatedAt) return lastStreamActivityAt;
    if (!lastStreamActivityAt) return sessionUpdatedAt;
    // Return the more recent timestamp
    return sessionUpdatedAt > lastStreamActivityAt
      ? sessionUpdatedAt
      : lastStreamActivityAt;
  }, [sessionUpdatedAt, lastStreamActivityAt]);
  useEngagementTracking({
    sessionId,
    activityAt,
    updatedAt: sessionUpdatedAt,
    lastSeenAt: session?.lastSeenAt,
    hasUnread: session?.hasUnread,
    enabled: status.owner !== "external" && !isDomLingerParked,
  });
  return { activityAt, sessionUpdatedAt };
}
