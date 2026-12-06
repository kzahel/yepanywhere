// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientSummarySourceKey } from "../../lib/clientSummaryStore";

/**
 * A provider probe fills one host's cache. The named rechecks that follow a
 * list response must ask that same host, even after the user has switched to
 * another one; otherwise the other host's answers land in this host's cache.
 */
const hosts = vi.hoisted(() => {
  const transports = new Map<string, { fetch: ReturnType<typeof vi.fn> }>();
  return { transports, current: "relay:host-a" };
});

vi.mock("../../lib/sourceRuntime", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../../lib/sourceRuntime")>();
  const runtime = (sourceKey: string) => {
    const transport = hosts.transports.get(sourceKey);
    if (!transport) throw new Error(`no transport for ${sourceKey}`);
    return { sourceKey, transport };
  };
  return {
    ...original,
    getSourceRuntimeRegistry: () => ({
      getOrCreateSourceRuntime: runtime,
      getCurrentSourceRuntime: () => runtime(hosts.current),
    }),
  };
});

vi.mock("../useServerSettings", () => ({
  primeLocalServerSettings: vi.fn(),
}));

const HOST_A = "relay:host-a" as unknown as ClientSummarySourceKey;
const HOST_B = "relay:host-b" as unknown as ClientSummarySourceKey;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function row(name: string, installed: boolean) {
  return {
    name,
    displayName: name,
    installed,
    authenticated: installed,
    enabled: true,
  };
}

afterEach(() => {
  hosts.transports.clear();
  localStorage.clear();
  vi.resetModules();
});

describe("provider probes across a host switch", () => {
  it("keeps follow-up rechecks on the host whose list started them", async () => {
    const list = deferred<{ providers: ReturnType<typeof row>[] }>();
    let listReads = 0;
    // Codex was installed outside YA: the list still has its old row, and
    // the named recheck (and every later list) sees it installed.
    const hostA = {
      fetch: vi.fn((path: string) => {
        if (path !== "/providers") {
          return Promise.resolve({ provider: row("codex", true) });
        }
        listReads += 1;
        return listReads === 1
          ? list.promise
          : Promise.resolve({
              providers: [row("claude", true), row("codex", true)],
            });
      }),
    };
    const hostB = {
      fetch: vi.fn(async () => {
        throw new Error("host B must not be asked for host A's providers");
      }),
    };
    hosts.transports.set("relay:host-a", hostA);
    hosts.transports.set("relay:host-b", hostB);

    const { primeProviderCache } = await import("../useProviders");
    const { getProviderCache } = await import("../../lib/providerQuery");
    const priming = primeProviderCache(HOST_A);

    hosts.current = "relay:host-b";
    list.resolve({ providers: [row("claude", true), row("codex", false)] });
    await priming;

    // The recheck finds codex installed on host A and reloads host A's list.
    await vi.waitFor(() =>
      expect(hostA.fetch.mock.calls.map(([path]) => path)).toEqual([
        "/providers",
        "/providers/codex",
        "/providers",
      ]),
    );
    expect(hostB.fetch).not.toHaveBeenCalled();
    expect(getProviderCache(HOST_A)?.providers.map((p) => p.installed)).toEqual(
      [true, true],
    );
    expect(getProviderCache(HOST_B)).toBeUndefined();
  });
});
