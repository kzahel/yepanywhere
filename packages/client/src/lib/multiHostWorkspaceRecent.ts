/**
 * A bounded Recent sessions feed for background multi-host workspace hosts
 * (docs/tactical/203). The sidebar's own feeds read only the route's current
 * source, and a background host's Inbox tiers omit sessions the user has
 * already read, so All active hosts Recent would miss a recently updated
 * read session until that host was opened.
 *
 * While merged Recent is shown, each other live host keeps one page of its
 * newest sessions in its own summary store under a query of its own (so the
 * sidebar's feed state for that source is never replaced). It reads once,
 * then only on that host's own session activity, debounced; there is no
 * timer polling. Retention is reference counted per source, so the desktop
 * rail and mobile overlay share one feed.
 */
import {
  RETAINED_SESSION_COLLECTIONS_CAPABILITY,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type { GlobalSessionsResponse, VersionInfo } from "../api/client";
import { activityBus } from "./activityBus";
import { retainQueryRevalidation } from "./clientQueryRevalidation";
import { createGlobalSessionsCollectionQueryDescriptor } from "./clientSummaryQueries";
import type { ClientSummarySourceKey } from "./clientSummarySourceKey";
import {
  type BackgroundInboxOptions,
  retainWhileBackground,
} from "./multiHostWorkspaceInbox";
import type { YaSourceRuntime } from "./sourceRuntime";

export const MULTI_HOST_RECENT_FEED_LIMIT = 30;
const MULTI_HOST_RECENT_DEBOUNCE_MS = 1000;
const MULTI_HOST_RECENT_QUERY = createGlobalSessionsCollectionQueryDescriptor({
  limit: MULTI_HOST_RECENT_FEED_LIMIT,
});
const MULTI_HOST_RECENT_REVALIDATION_KEY = {
  endpoint: "global-sessions",
  owner: "multi-host-workspace-recent",
};
/** Activity that can add a session to, or reorder, the newest page. */
const MULTI_HOST_RECENT_REVALIDATE_EVENTS = [
  "refresh",
  "reconnect",
  "session-created",
  "session-updated",
  "session-metadata-changed",
  "session-seen",
  "session-catalog-updated",
] as const;

interface RetainedFeed {
  runtime: YaSourceRuntime;
  count: number;
  release: () => void;
}

const feeds = new Map<ClientSummarySourceKey, RetainedFeed>();

function isGlobalSessionsResponse(
  value: unknown,
): value is GlobalSessionsResponse {
  return (
    !!value &&
    Array.isArray((value as Partial<GlobalSessionsResponse>).sessions)
  );
}

function keepRecentLive(runtime: YaSourceRuntime): () => void {
  const { sourceKey } = runtime;
  let stopped = false;
  let version: Promise<VersionInfo | null> | null = null;
  const readVersion = () => {
    version ??= runtime.transport
      .fetch<VersionInfo>("/version")
      .catch(() => null);
    return version;
  };

  const refresh = async (): Promise<void> => {
    const requestStartedAt = Date.now();
    const params = new URLSearchParams({
      limit: String(MULTI_HOST_RECENT_FEED_LIMIT),
    });
    if (
      serverHasCapability(
        await readVersion(),
        RETAINED_SESSION_COLLECTIONS_CAPABILITY,
      )
    ) {
      params.set("summaryMode", "retained");
    }
    if (stopped) return;
    const response = await runtime.transport.fetch<unknown>(
      `/sessions?${params.toString()}`,
    );
    if (stopped || !isGlobalSessionsResponse(response)) return;
    runtime.summary.reportGlobalSessionsCollectionSnapshot(
      {
        query: MULTI_HOST_RECENT_QUERY,
        sessions: response.sessions,
        hasMore: response.hasMore === true,
        mode: "replace",
        catalog: response.catalog,
      },
      requestStartedAt,
    );
  };
  const revalidation = retainQueryRevalidation({
    sourceKey,
    key: MULTI_HOST_RECENT_REVALIDATION_KEY,
    subscriber: {
      events: [],
      debounceMs: MULTI_HOST_RECENT_DEBOUNCE_MS,
      run: () => refresh(),
    },
  });
  const unsubscribeActivity = MULTI_HOST_RECENT_REVALIDATE_EVENTS.map(
    (eventType) =>
      activityBus.onSource(sourceKey, eventType, () => revalidation.schedule()),
  );
  void refresh().catch(() => {
    // The host's status reports connection loss; later activity refreshes.
  });
  return () => {
    stopped = true;
    for (const unsubscribe of unsubscribeActivity) unsubscribe();
    revalidation.release();
  };
}

/**
 * Keep the host's newest sessions in its summary store while it is a
 * background source. Releasing every retention stops the feed.
 */
export function retainBackgroundRecentSessions(
  runtime: YaSourceRuntime,
  options: BackgroundInboxOptions = {},
): () => void {
  let feed = feeds.get(runtime.sourceKey);
  if (!feed || feed.runtime !== runtime) {
    feed?.release();
    feed = {
      runtime,
      count: 0,
      release: retainWhileBackground(runtime, keepRecentLive, options),
    };
    feeds.set(runtime.sourceKey, feed);
  }
  const retained = feed;
  retained.count += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    retained.count -= 1;
    if (retained.count > 0 || feeds.get(runtime.sourceKey) !== retained) {
      return;
    }
    feeds.delete(runtime.sourceKey);
    retained.release();
  };
}
