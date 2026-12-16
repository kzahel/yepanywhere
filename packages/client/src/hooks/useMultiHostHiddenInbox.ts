/**
 * Multi-Host Inbox's Show hidden: which hosts read their `includeHidden`
 * Inbox, and the retention that keeps that Inbox live on each of them.
 */
import {
  SESSION_LABELS_CAPABILITY,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { useEffect, useMemo, useRef } from "react";
import type { VersionInfo } from "../api/client";
import { isMultiHostSourceLive } from "../lib/multiHostInbox";
import type { MultiHostWorkspaceHostState } from "../lib/multiHostWorkspace";
import { retainMultiHostHiddenInbox } from "../lib/multiHostWorkspaceInbox";
import type { YaSourceRuntime } from "../lib/sourceRuntime";

interface HiddenInboxHold {
  runtime: YaSourceRuntime;
  version: VersionInfo | null;
  /** Hidden snapshots that started before this hold are not shown. */
  since: number;
  /** Unique per hold, even when two start within one millisecond. */
  generation: number;
}

const NO_HIDDEN_HOSTS: ReadonlyMap<string, number> = new Map();

/**
 * While `enabled`, keeps the `includeHidden` Inbox live for every live host
 * whose current connection's `/version` advertises `session-labels`, and
 * returns those hosts' ids, each with the earliest hidden snapshot start a
 * reader may show. A host joins only once that read answers; a reconnect or
 * replaced runtime drops it until the new connection's read answers, so a
 * downgraded host is never sent `includeHidden`.
 *
 * A hold starts afresh each time, so a hidden membership left from an
 * earlier hold (or another reader) is not shown before this hold's first
 * read lands; until then the host reads its default Inbox.
 */
export function useMultiHostHiddenInbox(
  hosts: readonly MultiHostWorkspaceHostState[],
  versions: ReadonlyMap<string, VersionInfo | null>,
  enabled: boolean,
): ReadonlyMap<string, number> {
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
      const hold = holds.get(hostId);
      if (!hold || hold.runtime !== runtime || hold.version !== version) {
        holds.set(hostId, {
          runtime,
          version: version ?? null,
          since: Date.now(),
          generation: ++generationRef.current,
        });
      }
    }
  }
  for (const hostId of holds.keys()) {
    if (!wanted.has(hostId)) holds.delete(hostId);
  }
  const signature = [...holds]
    .map(([hostId, hold]) => `${hostId}#${hold.generation}`)
    .join("|");
  const current = useMemo(() => {
    void signature;
    return new Map(holdsRef.current);
  }, [signature]);

  const retainedRef = useRef(
    new Map<string, { hold: HiddenInboxHold; release: () => void }>(),
  );
  useEffect(() => {
    const retained = retainedRef.current;
    for (const [hostId, entry] of retained) {
      if (current.get(hostId) === entry.hold) continue;
      retained.delete(hostId);
      entry.release();
    }
    for (const [hostId, hold] of current) {
      if (retained.has(hostId)) continue;
      retained.set(hostId, {
        hold,
        release: retainMultiHostHiddenInbox(hold.runtime, hold.version),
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
    if (current.size === 0) return NO_HIDDEN_HOSTS;
    return new Map([...current].map(([hostId, hold]) => [hostId, hold.since]));
  }, [current]);
}
