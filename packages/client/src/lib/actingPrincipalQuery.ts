import type { ActingPrincipal } from "@yep-anywhere/shared";
import {
  createClientQueryKey,
  ensureClientQuery,
  type ClientQueryRequestContext,
} from "./clientQueryController";
import type { ClientSummarySourceKey } from "./clientSummarySourceKey";
import {
  applySettingsQuerySnapshot,
  getServerSettingsSnapshot,
  SERVER_SETTINGS_QUERY_KEY,
  type ServerSettingsResponse,
} from "./serverSettingsQuery";
import { getSourceRuntimeRegistry } from "./sourceRuntime";
import type { SourceTransport } from "./transport/types";

export const ACTING_PRINCIPAL_QUERY_KEY = createClientQueryKey({
  endpoint: "acting-principal",
});

/**
 * Placeholder for the superuser when limited users are off or before the
 * server confirms identity. Callers must check `resolved` before treating it
 * as confirmed (topics/limited-users.md § Delivery v1).
 */
export const SUPERUSER_PRINCIPAL: ActingPrincipal = {
  superuser: true,
  username: null,
  switched: false,
  locked: false,
  enabled: false,
  hasLimitedUsers: false,
  logoutRedirect: "stay",
};

export interface ActingPrincipalSnapshot {
  principal: ActingPrincipal | null;
  observedAt?: number;
}

export const EMPTY_ACTING_PRINCIPAL_SNAPSHOT: ActingPrincipalSnapshot = {
  principal: null,
};

const actingPrincipalSnapshotsBySource = new Map<
  ClientSummarySourceKey,
  ActingPrincipalSnapshot
>();
const actingPrincipalSnapshotListeners = new Set<() => void>();

function emitActingPrincipalSnapshotChange(): void {
  for (const listener of Array.from(actingPrincipalSnapshotListeners)) {
    listener();
  }
}

export function subscribeActingPrincipalSnapshots(
  listener: () => void,
): () => void {
  actingPrincipalSnapshotListeners.add(listener);
  return () => {
    actingPrincipalSnapshotListeners.delete(listener);
  };
}

export function getActingPrincipalSnapshot(
  sourceKey: ClientSummarySourceKey,
): ActingPrincipalSnapshot {
  return (
    actingPrincipalSnapshotsBySource.get(sourceKey) ??
    EMPTY_ACTING_PRINCIPAL_SNAPSHOT
  );
}

function acceptActingPrincipalSnapshot(
  sourceKey: ClientSummarySourceKey,
  principal: ActingPrincipal,
  observedAt: number,
): void {
  const current = actingPrincipalSnapshotsBySource.get(sourceKey);
  if (current?.observedAt !== undefined && current.observedAt > observedAt) {
    return;
  }

  actingPrincipalSnapshotsBySource.set(sourceKey, { principal, observedAt });
  emitActingPrincipalSnapshotChange();
}

export function applyActingPrincipalSnapshot(
  principal: ActingPrincipal,
  context: ClientQueryRequestContext,
): void {
  acceptActingPrincipalSnapshot(
    context.sourceKey,
    principal,
    context.requestStartedAt,
  );
}

export function fetchActingPrincipalQuery(
  context: ClientQueryRequestContext,
): Promise<ActingPrincipal> {
  return getSourceRuntimeRegistry()
    .getOrCreateSourceRuntime(context.sourceKey)
    .transport.fetch<ActingPrincipal>("/users/me");
}

/**
 * Resolve the current source's acting principal on demand. Ensures server
 * settings first so servers with limited users disabled skip `/users/me`,
 * and propagates network errors so callers never fall back to an unconfirmed
 * superuser placeholder.
 */
export async function ensureActingPrincipal(
  sourceKey: ClientSummarySourceKey,
  transport?: Pick<SourceTransport, "fetch">,
): Promise<ActingPrincipal> {
  const resolveTransport = (key: ClientSummarySourceKey) =>
    transport ??
    getSourceRuntimeRegistry().getOrCreateSourceRuntime(key).transport;
  let settings = getServerSettingsSnapshot(sourceKey).settings;
  if (!settings) {
    await ensureClientQuery<ServerSettingsResponse>({
      sourceKey,
      key: SERVER_SETTINGS_QUERY_KEY,
      fetcher: (context) =>
        resolveTransport(context.sourceKey).fetch<ServerSettingsResponse>(
          "/settings",
        ),
      applySnapshot: applySettingsQuerySnapshot,
    });
    settings = getServerSettingsSnapshot(sourceKey).settings;
    if (!settings) {
      throw new Error("Server settings unavailable");
    }
  }
  if (settings.limitedUsersEnabled !== true) {
    return SUPERUSER_PRINCIPAL;
  }
  const retained = getActingPrincipalSnapshot(sourceKey).principal;
  if (retained) return retained;
  await ensureClientQuery<ActingPrincipal>({
    sourceKey,
    key: ACTING_PRINCIPAL_QUERY_KEY,
    fetcher: (context) =>
      resolveTransport(context.sourceKey).fetch<ActingPrincipal>("/users/me"),
    applySnapshot: applyActingPrincipalSnapshot,
  });
  const resolved = getActingPrincipalSnapshot(sourceKey).principal;
  if (!resolved) {
    throw new Error("Acting principal unavailable");
  }
  return resolved;
}

export function clearActingPrincipalSnapshot(
  sourceKey: ClientSummarySourceKey,
): void {
  actingPrincipalSnapshotsBySource.delete(sourceKey);
  emitActingPrincipalSnapshotChange();
}

export function resetActingPrincipalQueryForTests(): void {
  actingPrincipalSnapshotsBySource.clear();
  actingPrincipalSnapshotListeners.clear();
}
