import { afterEach, expect, it, type Mock, vi } from "vitest";
import { CoreApiError } from "../../src/core-api/errors.js";
import type { ApiReadPort } from "../../src/core-api/read-port.js";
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

/** A hub watching one paired peer whose every reply the test supplies. */
async function fleetHub(read: Mock<ApiReadPort>) {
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
  return { hub, peer, operations, invitation, install, bus, api, service };
}

it("bounds retries, stops on denial or incompatibility, and releases stream and watcher timers", async () => {
  const read = vi.fn<ApiReadPort>().mockRejectedValue(offline);
  const { hub, peer, operations, invitation, install, bus, api, service } =
    await fleetHub(read);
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

type Snapshot = Record<string, unknown>;

/** A connected peer. A quiet follow answers at once, so the hub paces it. */
async function connectedPeer(first: (id: string) => Snapshot) {
  let snapshot: (id: string) => Snapshot | Promise<Snapshot> = first;
  let follow: () => unknown = () => ({ changed: false, revision: 5 });
  let peerId = "";
  const inboxReads: number[] = [];
  const read = vi.fn<ApiReadPort>(async (operation, _principal, input) => {
    peerId = input?.serverId ?? "";
    if (operation !== "inbox") return follow();
    inboxReads.push(Date.now());
    return snapshot(peerId);
  });
  const fleet = await fleetHub(read);
  const statuses: string[] = [];
  fleet.service.subscribe(
    {
      close() {},
      changed: (_revision, hosts) =>
        void statuses.push(...hosts.map((host) => host.status)),
    },
    0,
  );
  // Past the publication already pending from startup.
  await vi.advanceTimersByTimeAsync(300);
  expect((await fleet.service.snapshot()).hosts[1]?.status).toBe("connected");
  statuses.length = 0;
  return {
    ...fleet,
    inboxReads,
    statuses,
    host: async () => (await fleet.service.snapshot()).hosts[1],
    serve(next: typeof snapshot) {
      snapshot = next;
    },
    answerFollow(next: typeof follow) {
      follow = next;
    },
  };
}

const reply = (id: string, extra: Snapshot = {}, host: Snapshot = {}) => ({
  ...empty,
  revision: 5,
  observedAt: new Date().toISOString(),
  host: { id, ...host },
  ...extra,
});
const row = (updatedAt: number, extra: Snapshot = {}) => ({
  sessionId: "s",
  projectId: "p",
  projectName: "P",
  updatedAt: new Date(updatedAt).toISOString(),
  ...extra,
});

it("rereads a quiet peer when a row ages out of its tier, and its health each minute", async () => {
  const aging = Date.now() - 30 * 60_000 + 20_000;
  const peer = await connectedPeer((id) =>
    reply(
      id,
      { recentActivity: [row(aging)] },
      { health: { load1: 1, activeSessions: 0 } },
    ),
  );
  peer.serve((id) =>
    reply(id, {}, { health: { load1: 9, activeSessions: 0 } }),
  );
  expect((await peer.service.snapshot()).recentActivity).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(aging + 30 * 60_000 - Date.now() - 500);
  expect(peer.inboxReads).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(3000);
  expect(peer.inboxReads).toHaveLength(2);
  const aged = await peer.service.snapshot();
  expect(aged.recentActivity).toEqual([]);
  expect(aged.hosts[1]?.health?.load1).toBe(9);

  // With nothing due to expire, only the health deadline remains.
  await vi.advanceTimersByTimeAsync(55_000);
  expect(peer.inboxReads).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(8000);
  expect(peer.inboxReads).toHaveLength(3);
  expect(peer.statuses).toEqual([]);
});

it("keeps a nudged peer connected and folds overlapping nudges into one reread", async () => {
  const peer = await connectedPeer((id) => reply(id));
  const held: (() => void)[] = [];
  peer.serve(
    (id) =>
      new Promise<Snapshot>((resolve) => held.push(() => resolve(reply(id)))),
  );
  peer.service.refreshPeer(peer.peer.id);
  await vi.advanceTimersByTimeAsync(100);
  expect(peer.inboxReads).toHaveLength(2);
  expect(await peer.host()).toMatchObject({ status: "connected" });
  expect((await peer.host())?.stale).toBeUndefined();

  peer.service.refreshPeer(peer.peer.id);
  peer.service.refreshPeer(peer.peer.id);
  await vi.advanceTimersByTimeAsync(100);
  expect(peer.inboxReads).toHaveLength(2);
  held.shift()!();
  await vi.advanceTimersByTimeAsync(100);
  expect(peer.inboxReads).toHaveLength(3);
  held.shift()!();
  await vi.advanceTimersByTimeAsync(5000);
  expect(peer.inboxReads).toHaveLength(3);
  expect(peer.statuses).toEqual([]);
});

it("rereads a restarted peer whose revision fell behind without a retry delay", async () => {
  const peer = await connectedPeer((id) => reply(id));
  peer.serve((id) => reply(id, { revision: 1, active: [row(Date.now())] }));
  peer.answerFollow(() => ({ changed: false, revision: 1 }));
  await vi.advanceTimersByTimeAsync(1900);
  expect(peer.inboxReads).toHaveLength(2);
  expect((await peer.service.snapshot()).active).toHaveLength(1);
  expect(peer.statuses).toEqual([]);
});

it("drops a relay name that could leave the relay route, keeping the host", async () => {
  const launcher = { serverId: "third", sessionId: "boss", serverLabel: "T" };
  const peer = await connectedPeer((id) =>
    reply(
      id,
      {
        active: [
          row(Date.now(), {
            createdByPeer: { ...launcher, relayUsername: ".." },
          }),
        ],
      },
      { relayUsername: ".." },
    ),
  );
  const data = await peer.service.snapshot();
  expect(data.hosts[1]).toMatchObject({ status: "connected" });
  expect(data.hosts[1]?.webTarget).toEqual({
    relayUrl: "wss://relay.example/ws",
  });
  expect(data.active[0]?.createdByPeer).toEqual(launcher);
});

it("isolates a listener that throws from the others and from shutdown", async () => {
  const { service, bus } = await connectedPeer((id) => reply(id));
  const broken = {
    changed: vi.fn(() => {
      throw new Error("Controller is already closed");
    }),
    close: vi.fn(() => {
      throw new Error("Controller is already closed");
    }),
  };
  const healthy = { changed: vi.fn(), close: vi.fn() };
  const { revision } = await service.snapshot();
  service.subscribe(broken, revision);
  service.subscribe(healthy, revision);
  const emit = () =>
    bus.emit({
      type: "session-metadata-changed",
      sessionId: "s",
      timestamp: new Date().toISOString(),
    });
  emit();
  await vi.advanceTimersByTimeAsync(50);
  emit();
  await vi.advanceTimersByTimeAsync(50);
  expect(healthy.changed).toHaveBeenCalledTimes(2);
  // Told once, then released.
  expect(broken.changed).toHaveBeenCalledOnce();
  expect(broken.close).toHaveBeenCalledOnce();

  const last = { changed: vi.fn(), close: broken.close };
  const after = { changed: vi.fn(), close: vi.fn() };
  service.subscribe(last, Infinity);
  service.subscribe(after, Infinity);
  service.dispose();
  expect(broken.close).toHaveBeenCalledTimes(2);
  expect(after.close).toHaveBeenCalledOnce();
  expect(vi.getTimerCount()).toBe(0);
});

it("holds events while the stream is over its limit and ends it when a write fails", async () => {
  const { service, api, bus } = await connectedPeer((id) => reply(id));
  const routes = createFleetInboxRoutes(service, api, () => "owner");
  const stream = await routes.request("/events");
  const reader = stream.body!.getReader();
  const decode = async () =>
    new TextDecoder().decode((await reader.read()).value);
  expect(await decode()).toContain("event: fleet-snapshot");

  const controller = ReadableStreamDefaultController.prototype;
  const size = vi.spyOn(controller, "desiredSize", "get").mockReturnValue(-1);
  const enqueue = vi.spyOn(controller, "enqueue");
  cleanup.push(() => void vi.restoreAllMocks());
  const change = async () => {
    bus.emit({
      type: "session-metadata-changed",
      sessionId: "s",
      timestamp: new Date().toISOString(),
    });
    await vi.advanceTimersByTimeAsync(50);
  };
  await change();
  // Past the keepalive interval as well.
  await vi.advanceTimersByTimeAsync(16_000);
  expect(enqueue).not.toHaveBeenCalled();

  size.mockRestore();
  await change();
  expect(await decode()).toContain("event: fleet-updated");
  enqueue.mockImplementation(() => {
    throw new TypeError("Controller is already closed");
  });
  await change();
  expect((await reader.read()).done).toBe(true);
  const writes = enqueue.mock.calls.length;
  await change();
  await vi.advanceTimersByTimeAsync(16_000);
  expect(enqueue).toHaveBeenCalledTimes(writes);
});
