import type { AppSessionSummary } from "@yep-anywhere/shared";
import { openBlockingAsks } from "@yep-anywhere/shared/transcript/yaAskBlocks";
/**
 * InboxContext - Fetch lifecycle and compatibility context for inbox data.
 *
 * Consolidates inbox fetching, reports accepted snapshots into the client
 * summary store, and exposes store-selected rows to existing consumers.
 * Supports an `enabled` option to pause fetching when inbox UI is not visible.
 */

import {
  SESSION_LABELS_CAPABILITY,
  serverHasCapability,
} from "@yep-anywhere/shared";
import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api } from "../api/client";
import type { InboxItem, InboxResponse } from "../api/inbox";
import { useInboxIncludeHiddenForSource } from "../hooks/useInboxIncludeHidden";
import {
  type RetainedClientQueryEvent,
  useRetainedClientQuery,
} from "../hooks/useRetainedClientQuery";
import { useRetainedVersionInfo } from "../hooks/useVersion";
import { isBrowserAppRoutePath } from "../lib/appHref";
import { authEvents } from "../lib/authEvents";
import type { ClientQueryRequestContext } from "../lib/clientQueryController";
import { isRemoteClient } from "../lib/connection";
import {
  catalogLoadState,
  type InboxSnapshotView,
} from "../lib/clientSummaryCollections";
import { collectionRequestMode } from "../lib/collectionRequestMode";
import { selectInboxResponse } from "../lib/clientSummaryQueries";
import { useClientSummaryState } from "../lib/clientSummaryStore";
import {
  INBOX_COLLECTION_UPDATES_PATH,
  INBOX_HIDDEN_QUERY_KEY,
  INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
  INBOX_QUERY_KEY,
  INBOX_REVALIDATE_EVENTS,
} from "../lib/inboxQuery";
import {
  EMPTY_INBOX_LINEAGE,
  inboxLineageFields,
  type InboxLineage,
} from "../lib/inboxLineage";
import { INBOX_TIERS, type InboxTier } from "../lib/inboxTiers";
import { useOptionalRemoteConnection } from "./RemoteConnectionContext";
import { useCurrentSourceRuntime } from "./SourceRuntimeContext";
import { useCollectionUpdates } from "../hooks/useCollectionUpdates";
import {
  collectionQueryIsLive,
  pauseCollectionUpdates,
} from "../lib/collectionUpdates";

// Re-export types for consumers
export type { InboxItem, InboxResponse } from "../api/inbox";

const INBOX_STALE_TIME_MS = 0;

interface ViewOrdering {
  tierOrder: TierOrder;
  /** Whether a snapshot was accepted (stable ordering applies after it). */
  hasInitialLoad: boolean;
  /** An older overlapping request cannot perturb a newer winner's order. */
  latestAcceptedRequestStartedAt: number;
}

const NO_LOADED_VIEWS: Readonly<Record<InboxSnapshotView, boolean>> = {
  default: false,
  includeHidden: false,
};

/**
 * Tracks the stable order of session IDs within each tier.
 * Used to prevent reordering during background revalidation while still allowing
 * items to move between tiers.
 */
type TierOrder = Record<InboxTier, string[]>;

/**
 * Merges new inbox data with existing tier order for UI stability.
 *
 * Rules:
 * - Existing items stay in their current position within a tier
 * - New items are appended at the end of their tier
 * - Items that are no longer in a tier are removed
 * - Items CAN move between tiers (that's meaningful state change)
 */
function mergeWithStableOrder(
  newData: InboxResponse,
  currentOrder: TierOrder,
): InboxResponse {
  const result: InboxResponse = {
    ...(newData.catalog ? { catalog: newData.catalog } : {}),
    ...inboxLineageFields(newData),
    needsAttention: [],
    active: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
  };

  for (const tier of INBOX_TIERS) {
    const newItems = newData[tier];
    const existingOrder = currentOrder[tier];

    // Build lookup map for quick access
    const newItemsMap = new Map(newItems.map((item) => [item.sessionId, item]));

    // First, add existing items that are still in this tier (preserving order)
    const orderedItems: InboxItem[] = [];
    for (const sessionId of existingOrder) {
      const item = newItemsMap.get(sessionId);
      if (item) {
        orderedItems.push(item);
      }
    }

    // Then, append new items that weren't in the existing order
    const existingSet = new Set(existingOrder);
    for (const item of newItems) {
      if (!existingSet.has(item.sessionId)) {
        orderedItems.push(item);
      }
    }

    result[tier] = orderedItems;
  }

  return result;
}

/**
 * Extracts the session ID order from inbox data.
 */
function extractTierOrder(data: InboxResponse): TierOrder {
  return {
    needsAttention: data.needsAttention.map((item) => item.sessionId),
    active: data.active.map((item) => item.sessionId),
    recentActivity: data.recentActivity.map((item) => item.sessionId),
    unread8h: data.unread8h.map((item) => item.sessionId),
    unread24h: data.unread24h.map((item) => item.sessionId),
  };
}

/**
 * Creates an empty tier order structure.
 */
function createEmptyTierOrder(): TierOrder {
  return {
    needsAttention: [],
    active: [],
    recentActivity: [],
    unread8h: [],
    unread24h: [],
  };
}

function createViewOrdering(): ViewOrdering {
  return {
    tierOrder: createEmptyTierOrder(),
    hasInitialLoad: false,
    latestAcceptedRequestStartedAt: 0,
  };
}

function getLocallyPatchableSessionUpdatedIds(
  inbox: InboxResponse,
): ReadonlySet<string> {
  const sessionIds = new Set<string>();
  for (const tier of ["needsAttention", "active", "recentActivity"] as const) {
    for (const item of inbox[tier]) {
      // A content event cannot make an already-unread row more unread, so its
      // content fields are safe to patch locally. A read row must revalidate:
      // only the server can compare its new updatedAt with the durable
      // last-seen marker and recompute inbox tier membership.
      if (item.hasUnread) {
        sessionIds.add(item.sessionId);
      }
    }
  }
  return sessionIds;
}

function getEventSessionId(data: unknown): string | null {
  if (
    typeof data !== "object" ||
    data === null ||
    !("sessionId" in data) ||
    typeof data.sessionId !== "string"
  ) {
    return null;
  }
  return data.sessionId;
}

/** Whether an update's questions put its session in or out of attention. */
function changesAttention(data: unknown, listed: boolean): boolean {
  const { asyncQuestions } = data as {
    asyncQuestions?: AppSessionSummary["asyncQuestions"];
  };
  return (
    asyncQuestions !== undefined &&
    openBlockingAsks(asyncQuestions).length > 0 !== listed
  );
}

interface InboxContextValue {
  /** Sessions requiring immediate user input (tool approval or question) */
  needsAttention: InboxItem[];
  /**
   * The rows that tell whether a request is still waiting: `needsAttention`
   * once the shown view has accepted a snapshot. Until then Show hidden shows
   * the rows it had when last on, so the default view's stand in; they list the
   * same requests, since visibility never hides those.
   */
  settledNeedsAttention: InboxItem[];
  /** Sessions with running processes (no pending input) */
  active: InboxItem[];
  /** Sessions updated in the last 30 minutes */
  recentActivity: InboxItem[];
  /** Unread sessions from the last 8 hours */
  unread8h: InboxItem[];
  /** Unread sessions from the last 24 hours */
  unread24h: InboxItem[];
  /**
   * Unarchived ancestors of tier rows that are in no tier, by session id;
   * empty when none are known or the server predates `inbox-hierarchy`.
   */
  parents: InboxLineage["parents"];
  /** Unarchived created children in no tier, by creator; empty like `parents`. */
  hiddenChildCounts: InboxLineage["hiddenChildCounts"];
  /** Full inbox response (all tiers) */
  inbox: InboxResponse;
  /** True while loading initial data */
  loading: boolean;
  /** Error from the last fetch attempt, if any */
  error: Error | null;
  /** An incomplete catalogue must not hide the sessions we could read. */
  warning?: Error | null;
  /** Force a full refresh with server sort order */
  refresh: () => Promise<void>;
  /** Refetch data (maintains stable ordering) */
  refetch: (forceFullSort?: boolean) => Promise<void>;
  /** Count of sessions needing attention */
  totalNeedsAttention: number;
  /** Count of active sessions */
  totalActive: number;
  /** Total count of all inbox items */
  totalItems: number;
  /** Whether fetching is enabled */
  enabled: boolean;
  /** Enable or disable fetching */
  setEnabled: (enabled: boolean) => void;
  /**
   * Whether rows include sessions their Inbox visibility hides. Always false
   * on servers without `session-labels`.
   */
  includeHidden: boolean;
}

const InboxContext = createContext<InboxContextValue | null>(null);

interface InboxProviderProps {
  children: ReactNode;
  /** Initial enabled state (default: true) */
  initialEnabled?: boolean;
}

export function InboxProvider({
  children,
  initialEnabled = true,
}: InboxProviderProps) {
  const remoteConnection = useOptionalRemoteConnection();
  const runtime = useCurrentSourceRuntime();
  const sourceKey = runtime.sourceKey;
  const sourceSummary = runtime.summary;
  const sourceKeyRef = useRef(sourceKey);
  sourceKeyRef.current = sourceKey;
  const sessionLabelsAvailable = serverHasCapability(
    useRetainedVersionInfo(sourceKey),
    SESSION_LABELS_CAPABILITY,
  );
  const [savedIncludeHidden] = useInboxIncludeHiddenForSource(sourceKey);
  // Servers without session labels never receive `includeHidden`.
  const includeHidden = sessionLabelsAvailable && savedIncludeHidden;
  const includeHiddenRef = useRef(includeHidden);
  includeHiddenRef.current = includeHidden;
  // The default Inbox stays live for every other reader (Multi-Host Inbox's
  // current host, sidebar counts); Show hidden only changes what this view
  // shows, from a second query of its own.
  const summaryState = useClientSummaryState();
  const defaultInbox = useMemo(
    () => selectInboxResponse(summaryState),
    [summaryState],
  );
  const inbox = useMemo(
    () =>
      includeHidden
        ? selectInboxResponse(summaryState, "includeHidden")
        : defaultInbox,
    [includeHidden, summaryState, defaultInbox],
  );
  const patchableIdsRef = useRef<
    Record<InboxSnapshotView, ReadonlySet<string>>
  >({ default: new Set(), includeHidden: new Set() });
  patchableIdsRef.current = {
    default: getLocallyPatchableSessionUpdatedIds(defaultInbox),
    includeHidden: includeHidden
      ? getLocallyPatchableSessionUpdatedIds(inbox)
      : new Set(),
  };
  const [enabled, setEnabled] = useState(initialEnabled);
  const isRemoteConnectionReady =
    !isRemoteClient() ||
    (remoteConnection !== null && remoteConnection.connection !== null);
  const queryEnabled =
    enabled &&
    !isBrowserAppRoutePath(window.location.pathname, "/login") &&
    !authEvents.loginRequired;
  const hiddenQueryEnabled = queryEnabled && includeHidden;

  // Each view keeps its own stable tier order and accepted-request fence.
  const orderingRef = useRef<Record<InboxSnapshotView, ViewOrdering>>({
    default: createViewOrdering(),
    includeHidden: createViewOrdering(),
  });
  const [loadedViews, setLoadedViews] = useState(NO_LOADED_VIEWS);

  useEffect(() => {
    void sourceKey;
    orderingRef.current = {
      default: createViewOrdering(),
      includeHidden: createViewOrdering(),
    };
    setLoadedViews(NO_LOADED_VIEWS);
  }, [sourceKey]);

  // Turning Show hidden on again starts from server order, not a stale one.
  useEffect(() => {
    if (includeHidden) return;
    orderingRef.current.includeHidden = createViewOrdering();
    setLoadedViews((current) =>
      current.includeHidden ? { ...current, includeHidden: false } : current,
    );
  }, [includeHidden]);

  /**
   * Applies inbox data to `requestView`'s membership and preserves its stable
   * tier ordering unless a foreground refresh asks for server sort order.
   */
  const applyInboxSnapshot = useCallback(
    (
      data: InboxResponse,
      context: ClientQueryRequestContext,
      requestView: InboxSnapshotView,
    ) => {
      const requestSourceKey = context.sourceKey;
      const requestStartedAt = context.requestStartedAt;
      const forceFullSort =
        typeof context.meta === "object" &&
        context.meta !== null &&
        "forceFullSort" in context.meta &&
        context.meta.forceFullSort === true;

      if (sourceKeyRef.current !== requestSourceKey) {
        sourceSummary.reportInboxCollectionSnapshot(
          data,
          requestStartedAt,
          requestView,
        );
        return;
      }
      // A hidden read still in flight when Show hidden turned off is dropped.
      if (requestView === "includeHidden" && !includeHiddenRef.current) return;

      const ordering = orderingRef.current[requestView];
      const nextInbox =
        !ordering.hasInitialLoad || forceFullSort
          ? data
          : mergeWithStableOrder(data, ordering.tierOrder);

      if (requestStartedAt < ordering.latestAcceptedRequestStartedAt) {
        return;
      }

      sourceSummary.reportInboxCollectionSnapshot(
        nextInbox,
        requestStartedAt,
        requestView,
      );
      ordering.tierOrder = extractTierOrder(nextInbox);
      ordering.latestAcceptedRequestStartedAt = requestStartedAt;
      ordering.hasInitialLoad = true;
      setLoadedViews((current) =>
        current[requestView] ? current : { ...current, [requestView]: true },
      );
    },
    [sourceSummary],
  );

  const shouldRevalidateFor = useCallback(
    (view: InboxSnapshotView, key: string) =>
      (event: RetainedClientQueryEvent) => {
        if (collectionQueryIsLive(runtime, key)) return false;
        if (event.eventType !== "session-updated") {
          return true;
        }

        const sessionId = getEventSessionId(event.data);
        return (
          sessionId === null ||
          !patchableIdsRef.current[view].has(sessionId) ||
          changesAttention(
            event.data,
            orderingRef.current[view].tierOrder.needsAttention.includes(
              sessionId,
            ),
          )
        );
      },
    [runtime],
  );
  const shouldRevalidateDefault = useMemo(
    () => shouldRevalidateFor("default", INBOX_QUERY_KEY),
    [shouldRevalidateFor],
  );
  const shouldRevalidateHidden = useMemo(
    () => shouldRevalidateFor("includeHidden", INBOX_HIDDEN_QUERY_KEY),
    [shouldRevalidateFor],
  );

  const fetchInbox = (hidden: boolean) => async () => {
    collectionRequestMode(sourceKey, {
      currentSourceKey: () => sourceKeyRef.current,
    });
    return api.getInbox(undefined, "retained", hidden);
  };

  const defaultQuery = useRetainedClientQuery<InboxResponse>({
    sourceKey,
    key: INBOX_QUERY_KEY,
    bootstrapTier: "navigation",
    enabled: queryEnabled,
    ready: isRemoteConnectionReady,
    hasData: loadedViews.default,
    staleTimeMs: INBOX_STALE_TIME_MS,
    revalidateOn: INBOX_REVALIDATE_EVENTS,
    shouldRevalidateEvent: shouldRevalidateDefault,
    fetcher: fetchInbox(false),
    applySnapshot: (data, context) =>
      applyInboxSnapshot(data, context, "default"),
  });
  const hiddenQuery = useRetainedClientQuery<InboxResponse>({
    sourceKey,
    key: INBOX_HIDDEN_QUERY_KEY,
    bootstrapTier: "navigation",
    enabled: hiddenQueryEnabled,
    ready: isRemoteConnectionReady,
    hasData: loadedViews.includeHidden,
    staleTimeMs: INBOX_STALE_TIME_MS,
    revalidateOn: INBOX_REVALIDATE_EVENTS,
    shouldRevalidateEvent: shouldRevalidateHidden,
    fetcher: fetchInbox(true),
    applySnapshot: (data, context) =>
      applyInboxSnapshot(data, context, "includeHidden"),
  });
  const refetchDefault = defaultQuery.refetch;
  const refetchHidden = hiddenQuery.refetch;

  useCollectionUpdates<InboxResponse>({
    runtime,
    key: INBOX_QUERY_KEY,
    path: INBOX_COLLECTION_UPDATES_PATH,
    catalogPresentation: "loading",
    enabled: queryEnabled && isRemoteConnectionReady,
    applySnapshot: (data, context) =>
      applyInboxSnapshot(data, context, "default"),
    fallback: () => {
      void refetchDefault({ background: true });
    },
  });
  useCollectionUpdates<InboxResponse>({
    runtime,
    key: INBOX_HIDDEN_QUERY_KEY,
    path: INBOX_INCLUDE_HIDDEN_COLLECTION_UPDATES_PATH,
    catalogPresentation: "loading",
    enabled: hiddenQueryEnabled && isRemoteConnectionReady,
    applySnapshot: (data, context) =>
      applyInboxSnapshot(data, context, "includeHidden"),
    fallback: () => {
      void refetchHidden({ background: true });
    },
  });

  /** Refetch every live view, so the shown and the shared Inbox both settle. */
  const refetchViews = useCallback(
    async (forceFullSort: boolean) => {
      const options = forceFullSort
        ? { meta: { forceFullSort: true } }
        : undefined;
      const hidden = includeHiddenRef.current;
      const resumeDefault = pauseCollectionUpdates(runtime, INBOX_QUERY_KEY);
      const resumeHidden = hidden
        ? pauseCollectionUpdates(runtime, INBOX_HIDDEN_QUERY_KEY)
        : null;
      try {
        await Promise.all([
          refetchDefault(options),
          hidden ? refetchHidden(options) : undefined,
        ]);
      } finally {
        resumeDefault();
        resumeHidden?.();
      }
    },
    [refetchDefault, refetchHidden, runtime],
  );

  /**
   * Force a full refresh with server-provided sort order.
   */
  const refresh = useCallback(() => refetchViews(true), [refetchViews]);

  const refetch = useCallback(
    (forceFullSort = false) => refetchViews(forceFullSort),
    [refetchViews],
  );

  const shownQuery = includeHidden ? hiddenQuery : defaultQuery;
  const loading = shownQuery.loading;
  const error = shownQuery.error;

  // Computed totals
  const totalNeedsAttention = inbox.needsAttention.length;
  const totalActive = inbox.active.length;
  const totalItems =
    inbox.needsAttention.length +
    inbox.active.length +
    inbox.recentActivity.length +
    inbox.unread8h.length +
    inbox.unread24h.length;
  const catalogState = catalogLoadState(inbox.catalog, totalItems);

  return (
    <InboxContext.Provider
      value={{
        needsAttention: inbox.needsAttention,
        settledNeedsAttention:
          includeHidden && !loadedViews.includeHidden
            ? defaultInbox.needsAttention
            : inbox.needsAttention,
        active: inbox.active,
        recentActivity: inbox.recentActivity,
        unread8h: inbox.unread8h,
        unread24h: inbox.unread24h,
        parents: inbox.parents ?? EMPTY_INBOX_LINEAGE.parents,
        hiddenChildCounts:
          inbox.hiddenChildCounts ?? EMPTY_INBOX_LINEAGE.hiddenChildCounts,
        inbox,
        loading: loading || (queryEnabled && catalogState.awaitingFirstRows),
        error,
        warning: catalogState.refreshError,
        refresh,
        refetch,
        totalNeedsAttention,
        totalActive,
        totalItems,
        enabled,
        setEnabled,
        includeHidden,
      }}
    >
      {children}
    </InboxContext.Provider>
  );
}

/**
 * Hook to access inbox data from the global context.
 * Must be used within an InboxProvider.
 */
export function useInboxContext() {
  const context = useContext(InboxContext);
  if (!context) {
    throw new Error("useInboxContext must be used within an InboxProvider");
  }
  return context;
}
