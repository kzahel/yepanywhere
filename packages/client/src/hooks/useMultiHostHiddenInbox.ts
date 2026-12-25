/**
 * Multi-Host Inbox's Show hidden: which hosts read their `includeHidden`
 * Inbox, and the retention that keeps that Inbox live on each of them.
 */
import {
  SESSION_LABELS_CAPABILITY,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import type { VersionInfo } from "../api/client";
import { isMultiHostSourceLive } from "../lib/multiHostInbox";
import type { MultiHostWorkspaceHostState } from "../lib/multiHostWorkspace";
import { retainMultiHostHiddenInbox } from "../lib/multiHostWorkspaceInbox";
import type { YaSourceRuntime } from "../lib/sourceRuntimeTypes";
import { transportConnectionGeneration } from "../lib/transportConnectionGeneration";

interface HiddenInboxHold {
  hostId: string;
  runtime: YaSourceRuntime;
  version: VersionInfo | null;
  /** The transport connection `version` was confirmed on. */
  connectionGeneration: number;
  /** Unique per hold, so a replaced hold's late report is not this one's. */
  generation: number;
}

const NO_HIDDEN_HOSTS: ReadonlySet<string> = new Set();
const NO_FRESH_HOLDS: ReadonlySet<number> = new Set();

/**
 * While `enabled`, keeps the `includeHidden` Inbox live for every live host
 * whose current connection's `/version` advertises `session-labels`, and
 * returns the ids of those hosts whose hidden membership is already fresh. A
 * host joins only once that read answers; a reconnect or replaced runtime
 * drops it until the new connection's read answers, so a downgraded host is
 * never sent `includeHidden`.
 *
 * Freshness is per hold, not per clock: a host's hidden membership is shown
 * only after its current hold reports that membership reflects it, so a
 * membership left from an earlier hold (or another reader) is never shown,
 * even if written within the same millisecond. Until then the host reads its
 * default Inbox.
 */
export function useMultiHostHiddenInbox(
  hosts: readonly MultiHostWorkspaceHostState[],
  versions: ReadonlyMap<string, VersionInfo | null>,
  enabled: boolean,
): ReadonlySet<string> {
  // Holds are derived while rendering, so a host whose connection changed
  // stops reading hidden rows in the same render that reports it.
  const holdsRef = useRef(new Map<string, HiddenInboxHold>());
  const generationRef = useRef(0);
  const holds = holdsRef.current;
  const wanted = new Set<string>();
  if (enabled) {
    for (const host of hosts) {
      const { hostId, runtime } = host;
      if (!runtime || !isMultiHostSourceLive(host)) continue;
      const version = versions.get(hostId);
      if (!serverHasCapability(version, SESSION_LABELS_CAPABILITY)) continue;
      wanted.add(hostId);
      // `useMultiHostVersions` drops a version whose connection generation
      // has moved on, so a version present now was read on this one.
      const connectionGeneration = transportConnectionGeneration(
        runtime.transport,
      );
      const hold = holds.get(hostId);
      if (
        !hold ||
        hold.runtime !== runtime ||
        hold.version !== version ||
        hold.connectionGeneration !== connectionGeneration
      ) {
        holds.set(hostId, {
          hostId,
          runtime,
          version: version ?? null,
          connectionGeneration,
          generation: ++generationRef.current,
        });
      }
    }
  }
  for (const hostId of holds.keys()) {
    if (!wanted.has(hostId)) holds.delete(hostId);
  }
  const signature = [...holds.values()]
    .map((hold) => `${hold.hostId}#${hold.generation}`)
    .join("|");
  const current = useMemo(() => {
    void signature;
    return [...holdsRef.current.values()];
  }, [signature]);

  const [freshHolds, setFreshHolds] = useState(NO_FRESH_HOLDS);
  const retainedRef = useRef(
    new Map<string, { hold: HiddenInboxHold; release: () => void }>(),
  );
  useEffect(() => {
    const retained = retainedRef.current;
    const currentByHost = new Map(current.map((hold) => [hold.hostId, hold]));
    for (const [hostId, entry] of retained) {
      if (currentByHost.get(hostId) === entry.hold) continue;
      retained.delete(hostId);
      entry.release();
    }
    const generations = new Set(current.map((hold) => hold.generation));
    setFreshHolds((previous) => {
      const kept = [...previous].filter((generation) =>
        generations.has(generation),
      );
      return kept.length === previous.size ? previous : new Set(kept);
    });
    for (const hold of current) {
      if (retained.has(hold.hostId)) continue;
      const markFresh = () => {
        if (retained.get(hold.hostId)?.hold !== hold) return;
        setFreshHolds((previous) =>
          previous.has(hold.generation)
            ? previous
            : new Set(previous).add(hold.generation),
        );
      };
      // Registered before retaining: a live hidden query reports at once.
      const entry = { hold, release: () => {} };
      retained.set(hold.hostId, entry);
      entry.release = retainMultiHostHiddenInbox(hold.runtime, hold.version, {
        onFresh: markFresh,
        connectionGeneration: hold.connectionGeneration,
      });
    }
  }, [current]);
  useEffect(() => {
    const retained = retainedRef.current;
    return () => {
      for (const { release } of retained.values()) release();
      retained.clear();
    };
  }, []);

  return useMemo(() => {
    const fresh = current
      .filter((hold) => freshHolds.has(hold.generation))
      .map((hold) => hold.hostId);
    return fresh.length === 0 ? NO_HIDDEN_HOSTS : new Set(fresh);
  }, [current, freshHolds]);
}
