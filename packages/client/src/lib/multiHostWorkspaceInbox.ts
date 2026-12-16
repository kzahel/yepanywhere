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
import type {
  ClientSummaryState,
  InboxSnapshotView,
} from "./clientSummaryCollections";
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
import { transportConnectionGeneration } from "./transportConnectionGeneration";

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
 * Collection updates are retained per consumer, so this and the route's own
 * hidden query never release each other's subscription.
 *
 * The hold is bound to the transport connection `version` was read on,
 * `connectionGeneration` (`transportConnectionGeneration`): a host that does
 * not advertise `session-labels`, or whose transport is not ready or has
 * since started another connection, is never sent `includeHidden`. The
 * moment the transport stops being ready, the hold retires, synchronously
 * aborting its read and releasing its collection query, before a
 * replacement connection could carry either. It stays retired; the next
 * connection gets a hold of its own once its own `/version` read confirms
 * the capability.
 *
 * `onFresh` reports, at most once per change, that the host's hidden
 * membership now reflects this hold rather than an earlier one.
 */
export function retainMultiHostHiddenInbox(
  runtime: YaSourceRuntime,
  version: VersionInfo | null,
  {
    onFresh,
    connectionGeneration,
  }: { onFresh?: () => void; connectionGeneration?: number } = {},
): () => void {
  const { transport } = runtime;
  const ready = () =>
    runtime.transport === transport &&
    transport.status.getSnapshot().state === "ready" &&
    (connectionGeneration === undefined ||
      transportConnectionGeneration(transport) === connectionGeneration);
  if (!serverHasCapability(version, SESSION_LABELS_CAPABILITY) || !ready()) {
    return () => {};
  }
  let retired = false;
  let unsubscribe = () => {};
  let stopLive: (() => void) | null = null;
  const retire = () => {
    if (retired) return;
    retired = true;
    unsubscribe();
    stopLive?.();
    stopLive = null;
  };
  unsubscribe = transport.status.subscribe(() => {
    if (!ready()) retire();
  });
  stopLive = keepInboxViewLive(
    runtime,
    HIDDEN_INBOX_VIEW,
    () => Promise.resolve(version),
    () => {
      if (!retired) onFresh?.();
    },
  );
  return retire;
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

function acceptedInboxSnapshotRef(
  state: ClientSummaryState,
  view: InboxSnapshotView,
): unknown {
  return view === "includeHidden"
    ? state.hiddenInbox?.rowDetails
    : state.inbox.rowDetails;
}

/**
 * `onFresh` runs whenever the store's membership for `query.view` is known to
 * be no older than this retention: its own read or update landed, or the
 * collection query is live, so its stream keeps that membership current.
 */
function keepInboxViewLive(
  runtime: YaSourceRuntime,
  query: InboxViewQuery,
  readVersion: () => Promise<VersionInfo | null>,
  onFresh: () => void = () => {},
): () => void {
  const { sourceKey } = runtime;
  let stopped = false;
  let releaseUpdates: (() => void) | null = null;
  // Aborting keeps a relay from re-issuing the read on a replacement socket.
  const abort = new AbortController();
  let nextReadSeq = 0;
  let lastOwnSnapshotRef: unknown;
  let lastOwnReadSeq = 0;

  const refresh = async (): Promise<void> => {
    const readSeq = ++nextReadSeq;
    const requestStartedAt = Date.now();
    // Exact slice identity (no default fallback for `includeHidden`): replaced
    // only when the store accepts a snapshot for this view. Survives stream
    // rebuilds, orders same-ms writes, and ignores dropped consumer frames.
    const acceptedAtStart = acceptedInboxSnapshotRef(
      runtime.summary.getSnapshot(),
      query.view,
    );
    const retained = serverHasCapability(
      await readVersion(),
      RETAINED_SESSION_COLLECTIONS_CAPABILITY,
    );
    if (stopped) return;
    const inbox = await runtime.transport.fetch<InboxResponse>(
      retained ? query.retainedPath : query.legacyPath,
      { signal: abort.signal },
    );
    // A read still in flight when this retention ends is discarded.
    if (stopped || !isInboxResponse(inbox)) return;
    // Allow this read if no newer snapshot landed since it started, or if the
    // only snapshot written since was an earlier REST read from this retention
    // (an activity-triggered newer read still supersedes an older one, while
    // any stream update or newer read supersedes this one).
    const currentRef = acceptedInboxSnapshotRef(
      runtime.summary.getSnapshot(),
      query.view,
    );
    const supersededByOlderOwnRead =
      currentRef !== undefined &&
      currentRef === lastOwnSnapshotRef &&
      lastOwnReadSeq < readSeq;
    if (currentRef === acceptedAtStart || supersededByOlderOwnRead) {
      runtime.summary.reportInboxCollectionSnapshot(
        inbox,
        requestStartedAt,
        query.view,
      );
      lastOwnSnapshotRef = acceptedInboxSnapshotRef(
        runtime.summary.getSnapshot(),
        query.view,
      );
      lastOwnReadSeq = readSeq;
    }
    onFresh();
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

  if (collectionQueryIsLive(runtime, query.key)) onFresh();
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
        onFresh();
      },
      fallback: () => revalidation.schedule(),
    });
  });

  return () => {
    stopped = true;
    abort.abort();
    for (const unsubscribe of unsubscribeActivity) unsubscribe();
    revalidation.release();
    releaseUpdates?.();
    releaseUpdates = null;
  };
}
