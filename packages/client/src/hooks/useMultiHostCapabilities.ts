/**
 * What each merged-Inbox host's own server advertises. The shared version
 * query reads through the route's current source, so each host's transport is
 * asked directly, once per connection: a replaced runtime or a reconnect
 * (which may land on an upgraded or downgraded server) is read again, and
 * until that read answers the host is treated as advertising nothing. A
 * reconnect is seen from the host's status and, so that one that comes and
 * goes before a render is not missed, from its transport's own connection
 * generation.
 */
import { serverHasCapability } from "@yep-anywhere/shared";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { VersionInfo } from "../api/client";
import type { MultiHostWorkspaceHostState } from "../lib/multiHostWorkspace";
import type { YaSourceRuntime } from "../lib/sourceRuntimeTypes";
import {
  subscribeTransportConnectionGeneration,
  transportConnectionGeneration,
  transportIsReady,
} from "../lib/transportConnectionGeneration";

type HostConnectionInput = Pick<
  MultiHostWorkspaceHostState,
  "hostId" | "runtime" | "status"
>;

interface TrackedConnection {
  runtime: YaSourceRuntime;
  connected: boolean;
  /** The transport connection generation this connection was seen on. */
  generation: number;
  connection: number;
}

interface ConnectedHost {
  hostId: string;
  runtime: YaSourceRuntime;
  /** `hostId#connection`, unique to this connection of this runtime. */
  key: string;
}

/** Each connected host's `/version` for its current connection; absent while unknown. */
export function useMultiHostVersions(
  hosts: readonly HostConnectionInput[],
): ReadonlyMap<string, VersionInfo | null> {
  useTransportGenerations(hosts);
  const trackedRef = useRef(new Map<string, TrackedConnection>());
  const connectionCountRef = useRef(0);
  // Connection identity is derived while rendering, so a replaced runtime or
  // a reconnect fails closed in the same render that reports it.
  const tracked = trackedRef.current;
  const present = new Set<string>();
  const connectedHosts: ConnectedHost[] = [];
  for (const { hostId, runtime, status } of hosts) {
    if (!runtime) continue;
    present.add(hostId);
    // A workspace snapshot can still say connected while the transport is
    // down; a read then would answer for no connection.
    const connected =
      status === "connected" && transportIsReady(runtime.transport);
    const generation = transportConnectionGeneration(runtime.transport);
    let entry = tracked.get(hostId);
    if (
      !entry ||
      entry.runtime !== runtime ||
      entry.generation !== generation ||
      (connected && !entry.connected)
    ) {
      entry = {
        runtime,
        connected,
        generation,
        connection: ++connectionCountRef.current,
      };
      tracked.set(hostId, entry);
    } else {
      entry.connected = connected;
    }
    if (connected) {
      connectedHosts.push({
        hostId,
        runtime,
        key: `${hostId}#${entry.connection}`,
      });
    }
  }
  for (const hostId of tracked.keys()) {
    if (!present.has(hostId)) tracked.delete(hostId);
  }
  const connectionsKey = connectedHosts.map(({ key }) => key).join("|");
  const currentRef = useRef({ key: "", hosts: [] as ConnectedHost[] });
  if (currentRef.current.key !== connectionsKey) {
    currentRef.current = { key: connectionsKey, hosts: connectedHosts };
  }
  const current = currentRef.current.hosts;

  const [answers, setAnswers] = useState<
    ReadonlyMap<string, VersionInfo | null>
  >(() => new Map());
  // Connections already asked. A failed read answers with no capabilities
  // until the next connection or mount asks again.
  const askedRef = useRef(new Set<string>());
  const mountedRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    const asked = askedRef.current;
    return () => {
      mountedRef.current = false;
      asked.clear();
    };
  }, []);
  useEffect(() => {
    const asked = askedRef.current;
    for (const { runtime, key } of current) {
      if (asked.has(key)) continue;
      asked.add(key);
      void runtime.transport
        .fetch<VersionInfo>("/version")
        .catch(() => null)
        .then((version) => {
          if (!mountedRef.current) return;
          setAnswers((previous) => {
            const live = new Set(
              currentRef.current.hosts.map((host) => host.key),
            );
            const next = new Map(
              [...previous].filter(([answered]) => live.has(answered)),
            );
            return live.has(key) ? next.set(key, version) : next;
          });
        });
    }
  }, [current]);

  return useMemo(() => {
    const versions = new Map<string, VersionInfo | null>();
    for (const { hostId, key } of current) {
      const version = answers.get(key);
      if (version !== undefined) versions.set(hostId, version);
    }
    return versions;
  }, [current, answers]);
}

/** Re-render when any host's transport drops or becomes ready again. */
function useTransportGenerations(hosts: readonly HostConnectionInput[]): void {
  const transports = useMemo(
    () => hosts.flatMap(({ runtime }) => (runtime ? [runtime.transport] : [])),
    [hosts],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribes = transports.map((transport) =>
        subscribeTransportConnectionGeneration(transport, listener),
      );
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    [transports],
  );
  const getSnapshot = useCallback(
    () =>
      transports
        .map(
          (transport) =>
            `${transportConnectionGeneration(transport)}:${transportIsReady(transport) ? 1 : 0}`,
        )
        .join(","),
    [transports],
  );
  useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/** Host ids whose own server, on its current connection, advertises `capability`. */
export function multiHostCapabilityHosts(
  versions: ReadonlyMap<string, VersionInfo | null>,
  capability: string,
): ReadonlySet<string> {
  const hostIds = new Set<string>();
  for (const [hostId, version] of versions) {
    if (serverHasCapability(version, capability)) hostIds.add(hostId);
  }
  return hostIds;
}
