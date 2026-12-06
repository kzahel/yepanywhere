/**
 * Live per-host summaries for the merged Inbox and Recent surfaces
 * (docs/tactical/203). Each live checked host's source runtime already keeps
 * its Inbox current (Slice 1); this follows those stores without fetching.
 * Merged Recent additionally retains a bounded Recent feed per background
 * host, because Inbox tiers omit sessions the user has already read.
 */
import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";
import type { InboxResponse } from "../api/client";
import type { ClientSummaryState } from "../lib/clientSummaryCollections";
import {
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

/** Each live checked host's current Inbox tiers, in host order. */
export function useMultiHostInboxSources(
  hosts: readonly MultiHostWorkspaceHostState[],
): readonly MultiHostInboxSource[] {
  const live = useLiveSources(hosts);
  return useMemo(
    () =>
      live.map(({ host, state }) => ({
        host,
        inbox: cached(inboxByState, state, selectInboxResponse),
      })),
    [live],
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
  // Status changes rebuild the host list; retention follows runtimes only,
  // so a reconnecting peer never restarts every other host's feed.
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
  useEffect(() => {
    const releases = runtimes.map((runtime) =>
      retainBackgroundRecentSessions(runtime),
    );
    return () => {
      for (const release of releases) release();
    };
  }, [runtimes]);
}
