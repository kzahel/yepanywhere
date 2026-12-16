/**
 * Keeps a background multi-host workspace host's Inbox tiers live
 * (docs/tactical/203). The route's `InboxContext` owns the current source;
 * this owns each other checked host, using the same source-scoped Inbox
 * query: live collection updates where the server streams them, otherwise
 * debounced REST revalidation on Inbox-moving activity
 * (COLLECTION_UPDATES_LEGACY_FALLBACK).
 *
 * Multi-Host Inbox's Show hidden additionally keeps each capable host's
 * `includeHidden` Inbox live, the current host included, beside (never in
 * place of) its default Inbox.
 */
import {
  RETAINED_SESSION_COLLECTIONS_CAPABILITY,
  SERVER_CAPABILITIES,
  SESSION_LABELS_CAPABILITY,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type { InboxResponse, VersionInfo } from "../api/client";
import { activityBus } from "./activityBus";
import { retainQueryRevalidation } from "./clientQueryRevalidation";
import type { InboxSnapshotView } from "./clientSummaryCollections";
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
  INBOX_HIDDEN_QUERY_KEY,
  INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
  INBOX_QUERY_KEY,
  INBOX_REVALIDATE_EVENTS,
} from "./inboxQuery";
import type { YaSourceRuntime } from "./sourceRuntime";

const BACKGROUND_INBOX_DEBOUNCE_MS = 500;

/** One Inbox membership a host can keep live. */
interface InboxViewQuery {
  view: InboxSnapshotView;
  /** Collection-updates key, shared with the route's `InboxContext`. */
  key: string;
  legacyPath: string;
  retainedPath: string;
  /**
   * The route's revalidation owner applies its stable tier ordering;
   * background refetches use their own owner so neither displaces the
   * other's run.
   */
  revalidationKey: object;
}

const DEFAULT_INBOX_VIEW: InboxViewQuery = {
  view: "default",
  key: INBOX_QUERY_KEY,
  legacyPath: "/inbox",
  retainedPath: INBOX_COLLECTION_UPDATES_PATH,
  revalidationKey: {
    endpoint: "inbox",
    owner: "multi-host-workspace-background",
  },
};

// Spelled as `getInbox` spells them, so a host's single-host Show hidden and
// Multi-Host Inbox share one live query rather than two.
const HIDDEN_INBOX_VIEW: InboxViewQuery = {
  view: "includeHidden",
  key: INBOX_HIDDEN_QUERY_KEY,
  legacyPath: "/inbox?includeHidden=1",
  retainedPath: INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
  revalidationKey: {
    endpoint: "inbox",
    includeHidden: true,
    owner: "multi-host-inbox-hidden",
  },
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
 * Refresh the host's `includeHidden` Inbox now and keep it live, whether or
 * not the host is the route's current source: that host's `InboxContext`
 * reads hidden rows only while its own single-host Show hidden is on.
 * `version` is this connection's own `/version`; a host it does not show
 * advertising `session-labels` is never sent `includeHidden`. Collection
 * updates are retained per consumer, so this and the route's own hidden
 * query never release each other's subscription.
 */
export function retainMultiHostHiddenInbox(
  runtime: YaSourceRuntime,
  version: VersionInfo | null,
): () => void {
  if (!serverHasCapability(version, SESSION_LABELS_CAPABILITY)) {
    return () => {};
  }
  return keepInboxViewLive(runtime, HIDDEN_INBOX_VIEW, () =>
    Promise.resolve(version),
  );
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
  // Capabilities come from this host's own transport: the shared version
  // query and request-mode helpers read through the route's current source.
  let version: Promise<VersionInfo | null> | null = null;
  return keepInboxViewLive(runtime, DEFAULT_INBOX_VIEW, () => {
    version ??= runtime.transport
      .fetch<VersionInfo>("/version")
      .catch(() => null);
    return version;
  });
}

function keepInboxViewLive(
  runtime: YaSourceRuntime,
  query: InboxViewQuery,
  readVersion: () => Promise<VersionInfo | null>,
): () => void {
  const { sourceKey } = runtime;
  let stopped = false;
  let releaseUpdates: (() => void) | null = null;

  const refresh = async (): Promise<void> => {
    const requestStartedAt = Date.now();
    const retained = serverHasCapability(
      await readVersion(),
      RETAINED_SESSION_COLLECTIONS_CAPABILITY,
    );
    if (stopped) return;
    const inbox = await runtime.transport.fetch<InboxResponse>(
      retained ? query.retainedPath : query.legacyPath,
    );
    // A read still in flight when this retention ends is discarded.
    if (stopped || !isInboxResponse(inbox)) return;
    runtime.summary.reportInboxCollectionSnapshot(
      inbox,
      requestStartedAt,
      query.view,
    );
  };
  const revalidation = retainQueryRevalidation({
    sourceKey,
    key: query.revalidationKey,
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
      if (!collectionQueryIsLive(runtime, query.key)) {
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
    releaseUpdates = retainCollectionUpdates(runtime, query.key, {
      path: query.retainedPath,
      rows: 0,
      metadataFields: serverHasCapability(
        version,
        SERVER_CAPABILITIES.collectionMetadataFields,
      ),
      catalogPresentation: "loading",
      publish: async (body) => {
        if (stopped || !isInboxResponse(body)) return;
        runtime.summary.reportInboxCollectionSnapshot(
          body,
          Date.now(),
          query.view,
        );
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
