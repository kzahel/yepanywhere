import type { ProviderChildSessionSummary } from "@yep-anywhere/shared";
import { useCallback, useMemo } from "react";
import { newestProviderChildren } from "../lib/liveProviderChildren";
import {
  type ProviderChildTurn,
  providerChildTurn,
} from "../lib/providerChildStatus";
import { type ProcessInfo, useProcesses } from "./useProcesses";

interface ListedSession {
  id: string;
  activity?: string | null;
  providerChildren?: ProviderChildSessionSummary[];
  providerChildrenObservedAt?: number;
}

/** Each listed session's children and the turn they are judged against. */
export function useListedProviderChildren(): (session: ListedSession) => {
  providerChildren: ProviderChildSessionSummary[] | undefined;
  childTurn: ProviderChildTurn;
} {
  const { processes, terminatedProcesses, observedAt } = useProcesses();
  const { live, bySessionId } = useMemo(() => {
    const live = new Map<string, ProcessInfo>();
    for (const process of processes) live.set(process.sessionId, process);
    const bySessionId = new Map<string, ProcessInfo>();
    for (const process of [...terminatedProcesses, ...processes])
      if (process.providerChildren?.length)
        bySessionId.set(process.sessionId, process);
    return { live, bySessionId };
  }, [processes, terminatedProcesses]);
  return useCallback(
    (session) => ({
      providerChildren: newestProviderChildren(
        session,
        bySessionId.get(session.id),
        observedAt,
      ),
      childTurn: providerChildTurn(
        session.activity,
        live.get(session.id)?.liveness,
      ),
    }),
    [bySessionId, live, observedAt],
  );
}
