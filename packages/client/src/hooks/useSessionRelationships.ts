import {
  type ActingPrincipal,
  SERVER_CAPABILITIES,
  type SessionRelationshipPage,
  serverHasCapability,
} from "@yep-anywhere/shared";
import type { VersionInfo } from "../api/client";
import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  createSessionRelationshipsApi,
  type SessionCreatorRelationshipDirection,
} from "../api/sessionRelationshipsClient";
import { useCurrentSourceRuntime } from "../contexts/SourceRuntimeContext";
import { useOptionalRemoteConnection } from "../contexts/RemoteConnectionContext";
import {
  createClientQueryKey,
  invalidateClientQuery,
} from "../lib/clientQueryController";
import { isCatalogRefreshingEvent } from "../lib/clientQueryRevalidation";
import { isRemoteClient } from "../lib/connection";
import { useActingPrincipal } from "./useActingPrincipal";
import { useRetainedClientQuery } from "./useRetainedClientQuery";
import { useVersion } from "./useVersion";

export function canReadSessionRelationships(
  resolved: boolean,
  principal: ActingPrincipal,
  version: VersionInfo | null,
): boolean {
  return (
    resolved &&
    principal.superuser &&
    principal.username === null &&
    serverHasCapability(version, SERVER_CAPABILITIES.sessionRelationships)
  );
}

export function useCanReadSessionRelationships(): boolean {
  const { resolved, principal } = useActingPrincipal();
  const { version } = useVersion();
  return canReadSessionRelationships(resolved, principal, version);
}

interface Entry {
  page: SessionRelationshipPage | null;
  listeners: Set<() => void>;
  lifetime: AbortController;
}

// Only mounted query consumers retain page data. The last release invalidates
// controller coverage too, so a later consumer cannot accept a missing snapshot.
const entries = new Map<string, Entry>();
const EVENTS = [
  "refresh",
  "reconnect",
  "session-metadata-changed",
  "session-catalog-updated",
] as const;
const NO_EVENTS = [] as const;

/** One bounded page, acquired only while its relationship viewer is mounted. */
export function useSessionRelationships(
  projectId: string,
  sessionId: string,
  cursor?: string,
  {
    enabled = true,
    creatorDirection,
  }: {
    enabled?: boolean;
    creatorDirection?: SessionCreatorRelationshipDirection;
  } = {},
) {
  const runtime = useCurrentSourceRuntime();
  const { sourceKey } = runtime;
  const remote = useOptionalRemoteConnection();
  const ready = !isRemoteClient() || Boolean(remote?.connection);
  const api = useMemo(
    () =>
      createSessionRelationshipsApi(
        runtime.transport.fetch.bind(runtime.transport),
      ),
    [runtime],
  );
  const key = useMemo(
    () =>
      createClientQueryKey({
        endpoint: "session-relationships",
        projectId,
        sessionId,
        cursor: cursor ?? null,
        creatorDirection: creatorDirection ?? null,
      }),
    [projectId, sessionId, cursor, creatorDirection],
  );
  const entryKey = JSON.stringify([sourceKey, key]);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!enabled) return () => {};
      let entry = entries.get(entryKey);
      if (!entry) {
        entry = {
          page: null,
          listeners: new Set(),
          lifetime: new AbortController(),
        };
        entries.set(entryKey, entry);
      }
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
        if (entry.listeners.size || entries.get(entryKey) !== entry) return;
        entries.delete(entryKey);
        invalidateClientQuery(sourceKey, key);
        entry.lifetime.abort();
      };
    },
    [enabled, entryKey, key, sourceKey],
  );
  const snapshot = useCallback(
    () => (enabled ? (entries.get(entryKey)?.page ?? null) : null),
    [enabled, entryKey],
  );
  const page = useSyncExternalStore(subscribe, snapshot, () => null);
  const query = useRetainedClientQuery({
    sourceKey,
    key,
    enabled,
    ready,
    hasData: page !== null,
    // Page one follows accepted-fact notifications. Later pages deliberately
    // remain a keyset view until the user refreshes from the beginning.
    revalidateOn: cursor || creatorDirection ? NO_EVENTS : EVENTS,
    shouldRevalidateEvent: (event) => !isCatalogRefreshingEvent(event),
    fetcher: async () => {
      const entry = entries.get(entryKey);
      if (!entry) throw new Error("Relationship viewer was released");
      return {
        page: await api.read(
          projectId,
          sessionId,
          cursor,
          entry.lifetime.signal,
          creatorDirection,
        ),
        entry,
      };
    },
    applySnapshot: ({ page, entry }) => {
      if (entries.get(entryKey) !== entry) return;
      entry.page = page;
      for (const listener of entry.listeners) listener();
    },
  });
  return { page, ...query };
}
