/**
 * Which merged-Inbox hosts advertise a capability. The shared version query
 * reads through the route's current source, so each host's own transport is
 * asked once per pooled runtime; a failed read is retried on the next mount.
 */
import { serverHasCapability } from "@yep-anywhere/shared";
import { useEffect, useMemo, useState } from "react";
import type { VersionInfo } from "../api/client";
import type { YaSourceRuntime } from "../lib/sourceRuntime";

const versions = new WeakMap<YaSourceRuntime, Promise<VersionInfo | null>>();

function readHostVersion(runtime: YaSourceRuntime) {
  let version = versions.get(runtime);
  if (!version) {
    version = runtime.transport.fetch<VersionInfo>("/version").catch(() => {
      versions.delete(runtime);
      return null;
    });
    versions.set(runtime, version);
  }
  return version;
}

const NO_HOSTS: ReadonlySet<string> = new Set();

/** Host ids whose own server advertises `capability`. */
export function useMultiHostCapabilityHosts(
  hosts: readonly { hostId: string; runtime: YaSourceRuntime | null }[],
  capability: string,
): ReadonlySet<string> {
  const runtimes = useMemo(
    () =>
      hosts.flatMap(({ hostId, runtime }) =>
        runtime ? [{ hostId, runtime }] : [],
      ),
    [hosts],
  );
  const [supported, setSupported] = useState<{
    runtimes: typeof runtimes;
    hostIds: ReadonlySet<string>;
  }>({ runtimes, hostIds: NO_HOSTS });
  useEffect(() => {
    let cancelled = false;
    void Promise.all(
      runtimes.map(async ({ hostId, runtime }) =>
        serverHasCapability(await readHostVersion(runtime), capability)
          ? hostId
          : null,
      ),
    ).then((ids) => {
      if (cancelled) return;
      const hostIds = new Set(ids.filter((id) => id !== null));
      setSupported({ runtimes, hostIds });
    });
    return () => {
      cancelled = true;
    };
  }, [runtimes, capability]);
  // Until this host set's reads settle, keep the last answer for hosts that
  // remain; a host that left contributes nothing.
  return useMemo(() => {
    if (supported.runtimes === runtimes) return supported.hostIds;
    const present = new Set(runtimes.map(({ hostId }) => hostId));
    return new Set([...supported.hostIds].filter((id) => present.has(id)));
  }, [supported, runtimes]);
}
