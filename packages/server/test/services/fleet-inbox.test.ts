import { afterEach, expect, it, vi } from "vitest";
import { CoreApiError } from "../../src/core-api/errors.js";
import { createFleetInboxRoutes } from "../../src/routes/fleet-inbox.js";
import { FleetInboxService } from "../../src/services/fleet-inbox.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { protectedProfile } from "../core-api/peer-fixture.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of cleanup.splice(0).reverse()) await close();
});

const empty = {
  needsAttention: [],
  active: [],
  recentActivity: [],
  unread8h: [],
  unread24h: [],
};
const offline = new CoreApiError(
  "peer_unavailable",
  "private endpoint detail",
  503,
);

it("bounds retries, stops on denial or incompatibility, and releases stream and watcher timers", async () => {
  const hub = await protectedProfile(cleanup);
  const peer = await protectedProfile(cleanup);
  const operations = ["inbox", "followInbox"];
  const invitation = await peer.manager.issue({
    sourceServerId: hub.id,
    projects: ["p"],
    operations,
    expiresAt: Date.now() + 600_000,
  });
  const install = (credential: typeof invitation) =>
    hub.manager.store.importOutgoing(
      {
        invitation: credential,
        operations,
        allowAgentSessions: false,
        replace: true,
        route: {
          kind: "relay",
          url: "wss://relay.example/ws",
          username: "private-peer-route",
        },
      },
      hub.manager.store.currentRevision(),
    );
  await install(invitation);
  const bus = new EventBus();
  const read = vi.fn().mockRejectedValue(offline);
  const api = { read };
  vi.useFakeTimers();
  const service = new FleetInboxService({
    api,
    manager: hub.manager,
    bus,
    sources: hub.sources,
    relationships: () => hub.receipts.relationshipWriter.index,
    inbox: {
      revision: 1,
      read: async () => empty,
      wait: async () => {
        throw new Error("Unexpected local follow");
      },
    },
  });
  cleanup.push(() => service.dispose());
  const host = async () => (await service.snapshot()).hosts[1];
  await vi.advanceTimersByTimeAsync(0);
  expect(await host()).toMatchObject({
    status: "reconnecting",
    lastError: "peer_unavailable",
  });
  for (const ms of [2000, 4000, 8000, 15000, 30000, 30000]) {
    const count = read.mock.calls.length;
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(read).toHaveBeenCalledTimes(count);
    await vi.advanceTimersByTimeAsync(1);
    expect(read).toHaveBeenCalledTimes(count + 1);
  }
  expect((await host())?.status).toBe("offline");
  for (const [error, status] of [
    [new CoreApiError("forbidden", "denied", 403), "auth-required"],
    [new CoreApiError("peer_unsupported", "unsupported", 501), "unsupported"],
  ] as const) {
    read.mockRejectedValueOnce(error);
    const count = read.mock.calls.length;
    service.refreshPeer(peer.id);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(read).toHaveBeenCalledTimes(count + 1);
    expect((await host())?.status).toBe(status);
  }

  const writer = hub.receipts.relationshipWriter;
  writer.outboundWithinTransaction({
    id: "edge",
    operation: "createSession",
    state: "confirmed",
    sourceServerId: hub.id,
    sourceSessionId: "shared",
    sourceLaunchId: "launch",
    destinationServerId: peer.id,
    destinationSessionId: "shared",
    createdAt: new Date().toISOString(),
  });
  read.mockResolvedValueOnce({
    ...empty,
    revision: 2,
    observedAt: new Date().toISOString(),
    host: { id: peer.id, relayUsername: "browser-name" },
    active: [
      {
        sessionId: "shared",
        projectId: "p",
        projectName: "P",
        updatedAt: new Date().toISOString(),
      },
    ],
  });
  service.refreshPeer();
  await vi.advanceTimersByTimeAsync(0);
  expect((await host())?.webTarget).toEqual({
    relayUsername: "browser-name",
    relayUrl: "wss://relay.example/ws",
  });
  const data = await service.snapshot();
  expect(data.active[0]).toMatchObject({
    stale: true,
    createdBy: {
      serverId: hub.id,
      sessionId: "shared",
      trust: "local-authenticated",
    },
  });
  expect(JSON.stringify(data)).not.toContain("private-peer-route");
  await vi.advanceTimersByTimeAsync(invitation.expiresAt - Date.now());
  expect((await host())?.status).toBe("auth-required");
  expect((await service.snapshot()).active).toEqual([]);
  const routes = createFleetInboxRoutes(service, api, () => "owner");
  const abort = new AbortController();
  const stream = await routes.request("/events", { signal: abort.signal });
  const reader = stream.body!.getReader();
  await reader.read();
  await vi.advanceTimersByTimeAsync(15000);
  expect(new TextDecoder().decode((await reader.read()).value)).toContain(
    ": keepalive",
  );
  abort.abort();
  expect((await reader.read()).done).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
  const next = await routes.request("/events");
  await next.body!.cancel();
  expect(vi.getTimerCount()).toBe(0);
  const rotated = await peer.manager.issue(
    { projects: ["p"], operations, expiresAt: Date.now() + 600_000 },
    invitation.credentialId,
  );
  await install(rotated);
  await vi.advanceTimersByTimeAsync(0);
  expect((await host())?.status).toBe("reconnecting");
  expect(vi.getTimerCount()).toBeGreaterThan(0);
  service.dispose();
  expect(vi.getTimerCount()).toBe(0);
  expect(bus.subscriberCount).toBe(0);
});
