/**
 * Live per-host summaries for the merged Inbox and Recent surfaces
 * (docs/tactical/203). Each live checked host's source runtime already keeps
 * its Inbox current (Slice 1); this follows those stores without fetching.
 * Merged Recent additionally retains a bounded Recent feed per background
 * host, because Inbox tiers omit sessions the user has already read; merged
 * Inbox retains each host's draft decorations for its rows' Draft badges. * Merged Inbox's Show hidden reads a host's `includeHidden` membership once
 * `useMultiHostHiddenInbox` has a fresh one for it.
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { InboxResponse } from "../api/client";
import type { ClientSummaryState } from "../lib/clientSummaryCollections";
import {
  selectDraftSessionIds,
  selectInboxResponse,
  selectRecentSessionRecords,
} from "../lib/clientSummaryQueries";
import {
  isMultiHostSourceLive,
  type MultiHostInboxSource,
  type MultiHostRecentSource,
} from "../lib/multiHostInbox";
import type { MultiHostWorkspaceHostState } from "../lib/multiHostWorkspace";
import { retainBackgroundRecentSessions } from "../lib/multiHostWorkspaceRecent";
import type { YaSourceRuntime } from "../lib/sourceRuntime";
import type { SessionCollectionRecord } from "../lib/clientSummaryCollections";

interface LiveSource {
  host: MultiHostWorkspaceHostState;
  state: ClientSummaryState;
}

interface LiveSourcesStore {
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly LiveSource[];
}

const EMPTY_SOURCES: readonly LiveSource[] = [];
const inboxByState = new WeakMap<ClientSummaryState, InboxResponse>();
const hiddenInboxByState = new WeakMap<ClientSummaryState, InboxResponse>();
const recentByState = new WeakMap<
  ClientSummaryState,
  readonly SessionCollectionRecord[]
>();

function createLiveSourcesStore(
  hosts: readonly MultiHostWorkspaceHostState[],
): LiveSourcesStore {
  if (hosts.length === 0) {
    return { subscribe: () => () => {}, getSnapshot: () => EMPTY_SOURCES };
  }
  let cached: readonly LiveSource[] = EMPTY_SOURCES;
  return {
    subscribe(listener) {
      const unsubscribes = hosts.map((host) =>
        host.runtime
          ? host.runtime.summary.getStore().subscribe(listener)
          : null,
      );
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe?.();
      };
    },
    getSnapshot() {
      const states = hosts.map((host) => host.runtime?.summary.getSnapshot());
      const unchanged =
        cached.length === hosts.length &&
        cached.every(
          (source, index) =>
            source.host === hosts[index] && source.state === states[index],
        );
      if (unchanged) return cached;
      const next: LiveSource[] = [];
      hosts.forEach((host, index) => {
        const state = states[index];
        if (state) next.push({ host, state });
      });
      cached = next;
      return cached;
    },
  };
}

function useLiveSources(
  hosts: readonly MultiHostWorkspaceHostState[],
): readonly LiveSource[] {
  const live = useMemo(() => hosts.filter(isMultiHostSourceLive), [hosts]);
  const store = useMemo(() => createLiveSourcesStore(live), [live]);
  return useSyncExternalStore(
    store.subscribe,
    store.getSnapshot,
    store.getSnapshot,
  );
}

function cached<T>(
  cache: WeakMap<ClientSummaryState, T>,
  state: ClientSummaryState,
  select: (state: ClientSummaryState) => T,
): T {
  let value = cache.get(state);
  if (value === undefined) {
    value = select(state);
    cache.set(state, value);
  }
  return value;
}

export interface MultiHostInboxSourcesOptions {
  /**
   * Hosts that read their `includeHidden` Inbox, each with the earliest
   * hidden snapshot start they may show (from `useMultiHostHiddenInbox`).
   * Other hosts, and these until such a snapshot lands, read their default
   * Inbox, so a host never flashes empty or shows a stale hidden membership.
   */
  hiddenSince?: ReadonlyMap<string, number>;
}

function selectHostInbox(
  state: ClientSummaryState,
  hiddenSince: number | undefined,
): InboxResponse {
  const hiddenStartedAt = state.hiddenInbox?.requestStartedAt;
  if (
    hiddenSince !== undefined &&
    hiddenStartedAt !== undefined &&
    hiddenStartedAt >= hiddenSince
  ) {
    return cached(hiddenInboxByState, state, (current) =>
      selectInboxResponse(current, "includeHidden"),
    );
  }
  return cached(inboxByState, state, selectInboxResponse);
}

/** Each live checked host's current Inbox tiers and drafts, in host order. */
export function useMultiHostInboxSources(
  hosts: readonly MultiHostWorkspaceHostState[],
  { hiddenSince }: MultiHostInboxSourcesOptions = {},
): readonly MultiHostInboxSource[] {
  const live = useLiveSources(hosts);
  return useMemo(
    () =>
      live.map(({ host, state }) => ({
        host,
        inbox: selectHostInbox(state, hiddenSince?.get(host.hostId)),
        draftSessionIds: selectDraftSessionIds(state),
      })),
    [live, hiddenSince],
  );
}

/** Each live checked host's last-24-hours sessions, in host order. */
export function useMultiHostRecentSources(
  hosts: readonly MultiHostWorkspaceHostState[],
): readonly MultiHostRecentSource[] {
  const live = useLiveSources(hosts);
  return useMemo(
    () =>
      live.map(({ host, state }) => ({
        host,
        records: cached(recentByState, state, (current) =>
          selectRecentSessionRecords(current),
        ),
      })),
    [live],
  );
}

/**
 * While merged Recent is shown, keep a bounded Recent feed live for each
 * live host (the route's current host is served by the sidebar's own feed).
 */
export function useRetainedBackgroundRecent(
  hosts: readonly MultiHostWorkspaceHostState[],
): void {
  useRetainPerLiveRuntime(hosts, retainBackgroundRecentSessions);
}

const retainDraftDecorations = (runtime: YaSourceRuntime) =>
  runtime.summary.retainDraftDecorations();

/**
 * While merged Inbox is shown, keep each live host's draft decorations
 * current, so a row's Draft badge follows that host's unsent drafts.
 */
export function useRetainedMultiHostDraftDecorations(
  hosts: readonly MultiHostWorkspaceHostState[],
): void {
  useRetainPerLiveRuntime(hosts, retainDraftDecorations);
}

/**
 * Holds `retain(runtime)` for each live host's runtime, reconciling by
 * runtime: a host joining or leaving the live set acquires or releases only
 * its own retention, so the other hosts' listeners and scans keep running.
 * `retain` must be a stable reference.
 */
function useRetainPerLiveRuntime(
  hosts: readonly MultiHostWorkspaceHostState[],
  retain: (runtime: YaSourceRuntime) => () => void,
): void {
  // Status changes rebuild the host list; retention follows runtimes only,
  // so a reconnecting peer never restarts every other host's retention.
  const stableRef = useRef<readonly YaSourceRuntime[]>([]);
  const live: YaSourceRuntime[] = [];
  for (const host of hosts) {
    if (isMultiHostSourceLive(host) && host.runtime) live.push(host.runtime);
  }
  const previous = stableRef.current;
  if (
    previous.length !== live.length ||
    previous.some((runtime, index) => runtime !== live[index])
  ) {
    stableRef.current = live;
  }
  const runtimes = stableRef.current;
  const retainedRef = useRef(new Map<YaSourceRuntime, () => void>());
  useEffect(() => {
    const retained = retainedRef.current;
    const wanted = new Set(runtimes);
    for (const [runtime, release] of retained) {
      if (wanted.has(runtime)) continue;
      retained.delete(runtime);
      release();
    }
    for (const runtime of wanted) {
      if (!retained.has(runtime)) retained.set(runtime, retain(runtime));
    }
  }, [runtimes, retain]);
  useEffect(() => {
    const retained = retainedRef.current;
    return () => {
      for (const release of retained.values()) release();
      retained.clear();
    };
  }, []);
}
