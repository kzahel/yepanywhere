import { useCallback, useSyncExternalStore } from "react";
import type { ActingPrincipal } from "@yep-anywhere/shared";
import {
  ACTING_PRINCIPAL_QUERY_KEY,
  applyActingPrincipalSnapshot,
  EMPTY_ACTING_PRINCIPAL_SNAPSHOT,
  fetchActingPrincipalQuery,
  getActingPrincipalSnapshot,
  SUPERUSER_PRINCIPAL,
  subscribeActingPrincipalSnapshots,
} from "../lib/actingPrincipalQuery";
import { useClientSummarySourceKey } from "../lib/clientSummarySourceKey";
import { invalidateClientQuery } from "../lib/clientQueryController";
import { useRetainedClientQuery } from "./useRetainedClientQuery";
import { useServerSettings } from "./useServerSettings";

export { resetActingPrincipalQueryForTests as resetActingPrincipalForTests } from "../lib/actingPrincipalQuery";

const ACTING_PRINCIPAL_REVALIDATE_EVENTS = ["refresh", "reconnect"] as const;

export interface ActingPrincipalState {
  principal: ActingPrincipal;
  loading: boolean;
  /**
   * Whether `principal` is the server's answer rather than the superuser
   * placeholder. Before this is true the placeholder is indistinguishable
   * from a real superuser, so a caller that would send a superuser-only
   * request must wait: a switched superuser or a limited user would
   * otherwise fire one refused request on every load.
   */
  resolved: boolean;
  refresh: () => Promise<void>;
}

/**
 * Ask who this client is acting as. The request is skipped entirely while the
 * feature is off, which is the default: a server with one principal should
 * not answer an identity request on every page load.
 */
export function useActingPrincipal(): ActingPrincipalState {
  const sourceKey = useClientSummarySourceKey();
  const { settings } = useServerSettings();
  const enabled = settings?.limitedUsersEnabled === true;
  const snapshot = useSyncExternalStore(
    subscribeActingPrincipalSnapshots,
    () => getActingPrincipalSnapshot(sourceKey),
    () => EMPTY_ACTING_PRINCIPAL_SNAPSHOT,
  );

  const { loading: queryLoading, refetch } = useRetainedClientQuery({
    sourceKey,
    key: ACTING_PRINCIPAL_QUERY_KEY,
    enabled,
    hasData: snapshot.observedAt !== undefined,
    revalidateOn: ACTING_PRINCIPAL_REVALIDATE_EVENTS,
    fetcher: fetchActingPrincipalQuery,
    applySnapshot: applyActingPrincipalSnapshot,
  });

  const refresh = useCallback(async () => {
    if (!enabled) return;
    invalidateClientQuery(sourceKey, ACTING_PRINCIPAL_QUERY_KEY);
    await refetch({ force: true });
  }, [enabled, refetch, sourceKey]);

  const principal = enabled
    ? (snapshot.principal ?? SUPERUSER_PRINCIPAL)
    : SUPERUSER_PRINCIPAL;
  const loading = enabled && queryLoading;
  // Answers already held for this source stand while they are read again.
  const resolved =
    settings !== null && (!enabled || snapshot.principal != null);

  return { principal, loading, resolved, refresh };
}

/** Whether the acting principal is a limited user. */
export function isLimitedPrincipal(principal: ActingPrincipal): boolean {
  return principal.username !== null;
}

/**
 * Whether this client may be shown host-administration notices — a server
 * restart, a Codex or YA server update — that only the superuser can act on.
 * False until the principal is known, so a limited user never sees one flash.
 */
export function useCanAdministerHost(): boolean {
  const { principal, resolved } = useActingPrincipal();
  return resolved && !isLimitedPrincipal(principal);
}

/**
 * Whether this client may use public session shares and app links, the
 * bearer grants the server refuses to a limited user. False until the
 * principal is known, so a limited user sends none of those refused requests
 * and is shown no refusal in their place.
 */
export function useCanUseBearerGrants(): boolean {
  const { principal, resolved } = useActingPrincipal();
  return resolved && !isLimitedPrincipal(principal);
}
