/**
 * Keeps a background multi-host workspace host's Inbox tiers live
 * (docs/tactical/203). The route's `InboxContext` owns the current source;
 * this owns each other checked host, using the same source-scoped Inbox
 * query: live collection updates where the server streams them, otherwise
 * debounced REST revalidation on Inbox-moving activity
 * (COLLECTION_UPDATES_LEGACY_FALLBACK).
 */
import {
  RETAINED_SESSION_COLLECTIONS_CAPABILITY,
  SERVER_CAPABILITIES,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type { InboxResponse, VersionInfo } from "../api/client";
import { activityBus } from "./activityBus";
import { retainQueryRevalidation } from "./clientQueryRevalidation";
import {
  type ClientSummarySourceKey,
  getCurrentClientSummarySourceKey,
  subscribeClientSummarySourceKey,
} from "./clientSummarySourceKey";
import {
  collectionQueryIsLive,
  retainCollectionUpdates,
} from "./collectionUpdates";
import {
  INBOX_COLLECTION_UPDATES_PATH,
  INBOX_QUERY_KEY,
  INBOX_REVALIDATE_EVENTS,
} from "./inboxQuery";
import type { YaSourceRuntime } from "./sourceRuntime";

const BACKGROUND_INBOX_DEBOUNCE_MS = 500;
// The route's revalidation owner applies its stable tier ordering; background
// refetches use their own owner so neither displaces the other's run.
const BACKGROUND_INBOX_REVALIDATION_KEY = {
  endpoint: "inbox",
  owner: "multi-host-workspace-background",
};

export function isInboxResponse(value: unknown): value is InboxResponse {
  const inbox = value as Partial<InboxResponse> | null;
  return (
    !!inbox &&
    Array.isArray(inbox.needsAttention) &&
    Array.isArray(inbox.active) &&
    Array.isArray(inbox.recentActivity) &&
    Array.isArray(inbox.unread8h) &&
    Array.isArray(inbox.unread24h)
  );
}

export interface BackgroundInboxOptions {
  getCurrentSourceKey?: () => ClientSummarySourceKey;
  subscribeCurrentSourceKey?: (listener: () => void) => () => void;
}

/**
 * Refresh the host's Inbox now and keep it live while it is not the route's
 * current source. The returned release stops every subscription it made.
 */
export function retainBackgroundInbox(
  runtime: YaSourceRuntime,
  options: BackgroundInboxOptions = {},
): () => void {
  return retainWhileBackground(runtime, keepInboxLive, options);
}

/**
 * Run `keepLive` for the host only while it is not the route's current
 * source, whose own readers own its queries. The release stops it.
 */
export function retainWhileBackground(
  runtime: YaSourceRuntime,
  keepLive: (runtime: YaSourceRuntime) => () => void,
  options: BackgroundInboxOptions = {},
): () => void {
  const getCurrent =
    options.getCurrentSourceKey ?? getCurrentClientSummarySourceKey;
  const subscribeCurrent =
    options.subscribeCurrentSourceKey ?? subscribeClientSummarySourceKey;
  let stop: (() => void) | null = null;
  const sync = () => {
    const background = getCurrent() !== runtime.sourceKey;
    if (background && !stop) {
      stop = keepLive(runtime);
    } else if (!background && stop) {
      stop();
      stop = null;
    }
  };
  const unsubscribe = subscribeCurrent(sync);
  sync();
  return () => {
    unsubscribe();
    stop?.();
    stop = null;
  };
}

function keepInboxLive(runtime: YaSourceRuntime): () => void {
  const { sourceKey } = runtime;
  let stopped = false;
  let releaseUpdates: (() => void) | null = null;
  // Capabilities come from this host's own transport: the shared version
  // query and request-mode helpers read through the route's current source.
  let version: Promise<VersionInfo | null> | null = null;
  const readVersion = () => {
    version ??= runtime.transport
      .fetch<VersionInfo>("/version")
      .catch(() => null);
    return version;
  };

  const refresh = async (): Promise<void> => {
    const requestStartedAt = Date.now();
    const retained = serverHasCapability(
      await readVersion(),
      RETAINED_SESSION_COLLECTIONS_CAPABILITY,
    );
    if (stopped) return;
    const inbox = await runtime.transport.fetch<InboxResponse>(
      retained ? INBOX_COLLECTION_UPDATES_PATH : "/inbox",
    );
    if (stopped || !isInboxResponse(inbox)) return;
    runtime.summary.reportInboxCollectionSnapshot(inbox, requestStartedAt);
  };
  const revalidation = retainQueryRevalidation({
    sourceKey,
    key: BACKGROUND_INBOX_REVALIDATION_KEY,
    // Global activity carries only the route's source; this host's own
    // activity arrives source-scoped below and schedules the shared debounce.
    subscriber: {
      events: [],
      debounceMs: BACKGROUND_INBOX_DEBOUNCE_MS,
      run: () => refresh(),
    },
  });
  const unsubscribeActivity = INBOX_REVALIDATE_EVENTS.map((eventType) =>
    activityBus.onSource(sourceKey, eventType, () => {
      if (!collectionQueryIsLive(runtime, INBOX_QUERY_KEY)) {
        revalidation.schedule();
      }
    }),
  );

  void refresh().catch(() => {
    // The host's status reports connection loss; a later event refreshes.
  });
  void readVersion().then((version) => {
    if (
      stopped ||
      runtime.transport.capabilities.streamedResponses !== true ||
      !serverHasCapability(
        version,
        SERVER_CAPABILITIES.collectionQueryUpdates.name,
      )
    ) {
      return;
    }
    releaseUpdates = retainCollectionUpdates(runtime, INBOX_QUERY_KEY, {
      path: INBOX_COLLECTION_UPDATES_PATH,
      rows: 0,
      metadataFields: serverHasCapability(
        version,
        SERVER_CAPABILITIES.collectionMetadataFields,
      ),
      catalogPresentation: "loading",
      publish: async (body) => {
        if (stopped || !isInboxResponse(body)) return;
        runtime.summary.reportInboxCollectionSnapshot(body, Date.now());
      },
      fallback: () => revalidation.schedule(),
    });
  });

  return () => {
    stopped = true;
    for (const unsubscribe of unsubscribeActivity) unsubscribe();
    revalidation.release();
    releaseUpdates?.();
    releaseUpdates = null;
  };
}
