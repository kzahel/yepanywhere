import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import { useEffect, useMemo, useState } from "react";
import {
  type ProviderChildDisplayStatus,
  type ProviderChildTurn,
  providerChildActivityDeadline,
  providerChildDisplayStatus,
} from "../lib/providerChildStatus";

/**
 * Each child's displayed status by id. Only an unknown child that counts as
 * running arms a timer: one timeout, for when its activity window ends.
 */
export function useProviderChildStatuses(
  children: readonly ProviderChildSessionSummary[],
  turn: ProviderChildTurn,
): ReadonlyMap<string, ProviderChildDisplayStatus> {
  const [lastExpiry, setLastExpiry] = useState(0);
  const { inTurn, startedAt } = turn;
  const { statuses, nextExpiry } = useMemo(() => {
    const now = Math.max(lastExpiry, Date.now());
    let nextExpiry = Infinity;
    const statuses = new Map<string, ProviderChildDisplayStatus>();
    for (const child of children) {
      const status = providerChildDisplayStatus(
        child,
        { inTurn, startedAt },
        now,
      );
      statuses.set(child.id, status);
      if (status === "running" && !child.status)
        nextExpiry = Math.min(nextExpiry, providerChildActivityDeadline(child));
    }
    return { statuses, nextExpiry };
  }, [children, inTurn, lastExpiry, startedAt]);

  useEffect(() => {
    if (!Number.isFinite(nextExpiry) || nextExpiry <= lastExpiry) return;
    const timer = setTimeout(
      () => setLastExpiry(Date.now()),
      Math.min(Math.max(1, nextExpiry - Date.now()), 2_147_483_647),
    );
    return () => clearTimeout(timer);
  }, [nextExpiry, lastExpiry]);

  return statuses;
}
