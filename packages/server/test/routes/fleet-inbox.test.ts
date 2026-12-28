import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type FleetInboxResponse,
  type FleetInboxEvent,
  SERVER_CAPABILITIES,
  serverHasCapability,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { AuthService } from "../../src/auth/AuthService.js";
import { LimitedUsersService } from "../../src/auth/LimitedUsersService.js";
import { SUPERUSER } from "../../src/auth/principal.js";
import { SESSION_COOKIE_NAME } from "../../src/auth/routes.js";
import { receiptSchema } from "../../src/core-api/command-contracts.js";
import { inboxSchema } from "../../src/core-api/inbox-contracts.js";
import { readServerIdentity } from "../../src/core-api/server-identity.js";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { PeerAccessManager } from "../../src/peer-api/manager.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { RemoteAccessService } from "../../src/remote-access/RemoteAccessService.js";
import {
  dispatchRelay,
  relayStreamBody,
} from "../../src/routes/ws-stream-policy.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { createControllableIterator } from "../process.test-support.js";
import { createApp } from "../setup/create-app.js";
import { controlledProvider } from "../support/scripted-provider.js";
import {
  localCreator,
  recordCreation,
} from "../utils/created-session-facts.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  closeTestDiscoveryDatabases();
  vi.restoreAllMocks();
});

async function profile(name: string) {
  const dataDir = await mkdtemp(join(tmpdir(), "fleet-" + name));
  cleanup.push(() => rm(dataDir, { force: true, recursive: true }));
  const database = new DiscoverySqliteService({ dataDir });
  const db = database.getDatabase();
  cleanup.push(() => database.close());
  const id = readServerIdentity(db);
  const manager = new PeerAccessManager(id, dataDir, undefined, {
    runtimeControl: {},
  });
  cleanup.push(() => manager.close());
  const auth = new AuthService({ dataDir });
  const limited = new LimitedUsersService({ dataDir });
  const remote = new RemoteAccessService({ dataDir });
  const settings = new ServerSettingsService({ dataDir });
  const projects = new ProjectMetadataService({ dataDir });
  const metadata = createTestSessionMetadataService(dataDir);
  await Promise.all([
    manager.initialize(),
    auth.initialize(),
    limited.initialize(),
    settings.initialize(),
    projects.initialize(),
    metadata.initialize(),
    remote.initialize(),
  ]);
  await settings.updateSettings({
    agentApiManagementEnabled: true,
    limitedUsersEnabled: true,
  });
  const cwd = join(dataDir, "project");
  const projectId = toUrlProjectId(cwd);
  await mkdir(cwd);
  await projects.addProject(projectId, cwd);
  await remote.setRelayConfig({
    url: "wss://relay.example/ws",
    username: name,
  });
  await remote.configure("fixture-password");
  await remote.enable();
  const projectsDir = join(dataDir, "history");
  const dir = join(projectsDir, claudeCwdProjectDirectory(cwd));
  await mkdir(dir, { recursive: true });
  for (const sessionId of ["shared", "ancestor", "hidden", "supervisor"]) {
    const timestamp = new Date(
      Date.now() - (sessionId === "shared" ? 0 : 2 * 86400000),
    ).toISOString();
    await writeFile(
      join(dir, sessionId + ".jsonl"),
      JSON.stringify({
        timestamp,
        cwd,
        sessionId,
        type: "user",
        uuid: "msg-" + sessionId,
        message: { role: "user", content: name },
      }) + "\n",
    );
  }
  for (const child of ["shared", "hidden"])
    recordCreation(db, child, child, localCreator(db, "ancestor"));
  const bus = new EventBus();
  const controlled = createControllableIterator();
  const bind = vi.spyOn(manager, "bind");
  const instance = createApp({
    dataDir,
    discoverySqlite: database,
    peerAccess: manager,
    provider: controlledProvider({
      startSession: async (options) => {
        controlled.push({
          type: "system",
          subtype: "init",
          session_id: options.newSessionId,
        });
        const queue = new MessageQueue();
        void queue.generator().next();
        return {
          iterator: controlled.iterator,
          queue,
          abort: async () => controlled.finish(),
        };
      },
    }),
    projectsDir,
    getCatalogFamilies: () => ["claude"],
    sessionMetadataService: metadata,
    projectMetadataService: projects,
    serverSettingsService: settings,
    eventBus: bus,
    authService: auth,
    limitedUsersService: limited,
    remoteAccessService: remote,
    externalSessionsEnabled: false,
  });
  cleanup.push(async () => {
    for (const process of instance.supervisor.getAllProcesses())
      await instance.supervisor.abortProcess(process.id);
    await instance.disposeSessionReaders();
  });
  const router = bind.mock.results[0]!.value;
  if (!router) throw new Error("Missing peer router");
  if (!(instance.sessionCatalog instanceof RetainedSessionCollections))
    throw new Error("Missing retained catalog");
  await instance.sessionCatalog.refresh();
  const sockets = new Set<Socket>();
  const server = createServer();
  let online = true;
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    if (!online) socket.destroy();
  });
  server.on("upgrade", (req, socket, head) => {
    if (!manager.handleUpgrade(req, socket, head)) socket.destroy();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanup.push(async () => {
    await manager.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Missing test port");
  const route = {
    kind: "direct",
    url: `ws://127.0.0.1:${address.port}/peer/ws`,
  };
  const headers = {
    "X-Yep-Anywhere": "true",
    Cookie: `${SESSION_COOKIE_NAME}=${await auth.createSession("fixture")}`,
  };
  const request = (path: string, body?: unknown) =>
    instance.app.request("/api/fleet/" + path, {
      headers,
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
  const snapshot = async (): Promise<FleetInboxResponse> => {
    const response = await request("inbox");
    expect(response.status).toBe(200);
    return response.json();
  };
  return {
    id,
    projectId,
    route,
    manager,
    instance,
    bus,
    request,
    snapshot,
    router,
    auth,
    limited,
    remote,
    sockets,
    setOnline(value: boolean) {
      online = value;
      if (!online) for (const socket of sockets) socket.destroy();
    },
  };
}

type Profile = Awaited<ReturnType<typeof profile>>;
async function pair(hub: Profile, peer: Profile) {
  const operations = [
    "inbox",
    "followInbox",
    "createSession",
    "receipt",
    "session",
    "requests",
    "respond",
  ];
  const invitation = await peer.manager.issue({
    sourceServerId: hub.id,
    projects: [peer.projectId],
    operations,
    expiresAt: Date.now() + 600_000,
    acknowledgeExecutionAuthority: "server-account",
  });
  await hub.manager.importOutgoing({
    invitation,
    route: peer.route,
    operations,
    allowAgentSessions: true,
  });
  return invitation;
}

function streamEvents(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  const reader = response.body!.getReader();
  cleanup.push(() => reader.cancel());
  const decoder = new TextDecoder();
  const events: FleetInboxEvent[] = [];
  async function next() {
    while (!events.length) {
      const chunk = await reader.read();
      if (chunk.done) throw new Error("Stream ended");
      for (const line of decoder.decode(chunk.value).split("\n"))
        if (line.startsWith("data: ")) events.push(JSON.parse(line.slice(6)));
    }
    return events.shift()!;
  }
  return {
    reader,
    next,
    async status(serverId: string, status: string) {
      for (;;) {
        const event = await next();
        if (
          event.type === "fleet-host-status" &&
          event.host.serverId === serverId &&
          event.host.status === status
        )
          return;
      }
    },
  };
}

it("merges warm SRP follows, retains stale rows through a disconnect and fences retired routes", async () => {
  const [hub, a, b] = await Promise.all([
    profile("hub"),
    profile("peer-a"),
    profile("peer-b"),
  ]);
  const secret = (await pair(hub, a)).secret;
  await pair(hub, b);
  const ready = async () => {
    const data = await hub.snapshot();
    expect(data.hosts.map((h) => h.status)).toEqual([
      "connected",
      "connected",
      "connected",
    ]);
    return data;
  };
  await vi.waitFor(ready);
  const reads = vi.spyOn(hub.router, "read");
  const data = await ready();
  expect(reads).not.toHaveBeenCalled();
  expect(JSON.stringify(data)).not.toContain(secret);
  expect(data.recentActivity).toHaveLength(3);
  for (const host of [hub, a, b]) {
    expect(data.hiddenChildCounts?.[host.id + ":ancestor"]).toBe(1);
    expect(data.parents?.[host.id + ":ancestor"]?.serverId).toBe(host.id);
    expect(
      data.recentActivity.find((r) => r.serverId === host.id)?.createdBy,
    ).toEqual({
      serverId: host.id,
      sessionId: "ancestor",
      trust: "local-authenticated",
    });
  }
  expect(data.hosts[1]?.webTarget).toEqual({
    relayUsername: "peer-a",
    directUrl: a.route.url.replace("ws:", "http:").replace("/peer/ws", ""),
  });
  const stream = streamEvents(await hub.request("events"));
  expect(await stream.next()).toMatchObject({
    type: "fleet-snapshot",
    snapshot: { revision: data.revision },
  });
  for (const source of [hub, a]) {
    const revision = (await hub.snapshot()).revision;
    source.bus.emit({
      type: "session-metadata-changed",
      sessionId: "shared",
      timestamp: new Date().toISOString(),
    });
    expect(await stream.next()).toMatchObject({
      type: "fleet-updated",
      revision: expect.any(Number),
    });
    expect((await hub.snapshot()).revision).toBeGreaterThan(revision);
  }
  a.setOnline(false);
  await stream.status(a.id, "reconnecting");
  const stale = await hub.snapshot();
  expect(stale.hosts[1]).toMatchObject({
    stale: true,
    lastError: expect.any(String),
  });
  expect(stale.parents?.[a.id + ":ancestor"]?.stale).toBe(true);
  expect(stale.recentActivity.find((r) => r.serverId === a.id)?.stale).toBe(
    true,
  );
  a.setOnline(true);
  await stream.status(a.id, "connected");
  expect((await ready()).hosts[1]?.stale).toBeUndefined();
  b.setOnline(false);
  await stream.status(b.id, "reconnecting");
  b.setOnline(true);
  expect(
    await (await hub.request("refresh", { serverId: b.id })).json(),
  ).toEqual({ ok: true });
  await stream.status(b.id, "connected");
  await hub.manager.store.revokeOutgoing(a.id);
  expect(JSON.stringify(await hub.snapshot())).not.toContain(a.id);
  await hub.manager.setEnabled(false);
  expect((await hub.snapshot()).hosts).toHaveLength(1);
  await hub.manager.setEnabled(true);
  await vi.waitFor(async () =>
    expect((await hub.snapshot()).hosts[1]?.status).toBe("connected"),
  );
  await hub.instance.disposeSessionReaders();
  await vi.waitFor(() => expect(a.sockets.size + b.sockets.size).toBe(0));
  while (!(await stream.reader.read()).done) {
    /* drain queued events */
  }
  // Includes a real two-second automatic retry and three SRP profiles.
  // The loaded Linux workspace run hit the five-second default.
}, 12_000);

it("authenticates owners, stitches an unlisted launcher and forwards a pending approval once", async () => {
  const [hub, peer] = await Promise.all([profile("hub"), profile("peer")]);
  const app = hub.instance.app;
  expect((await app.request("/api/fleet/inbox")).status).toBe(403);
  await hub.limited.create({
    username: "reader",
    password: "fixture-only-password",
    viewProjects: [hub.projectId],
  });
  const headers = {
    Cookie: `${SESSION_COOKIE_NAME}=${await hub.auth.createSession("fixture", "reader")}`,
  };
  for (const path of ["inbox", "events"])
    expect((await app.request("/api/fleet/" + path, { headers })).status).toBe(
      403,
    );
  const version = await (await app.request("/api/version")).json();
  expect(serverHasCapability(version, SERVER_CAPABILITIES.fleetInbox)).toBe(
    true,
  );
  const request = {
    type: "request",
    id: "stream",
    method: "GET",
    path: "/api/fleet/events",
    stream: true,
  } as const;
  const tunneled = await dispatchRelay(
    request,
    new Request("http://localhost" + request.path),
    {
      kind: "srp",
      username: "hub",
      principal: {
        kind: "owner",
        credentialSalt: hub.remote.getCredentials()!.salt,
      },
      sessionId: "fixture",
      authenticationMethod: "srp-full",
      transportNonce: "nonce",
      transport: "relay",
      connectionId: "fixture",
      isActive: () => true,
      closeConnection() {},
      closeAfterResponse() {},
      deferAfterResponse() {},
    },
    { fetch: (req, env) => app.request(req, undefined, env) },
    {
      connectionPolicy: "srp_required",
      authState: "authenticated",
      sessionKey: new Uint8Array(32),
      transport: "relay",
      directLoginUsername: null,
      cleanupStarted: false,
    },
    true,
  );
  expect(tunneled.status).toBe(200);
  expect(relayStreamBody(request, tunneled, true, false)).toBe(tunneled.body);
  const relay = streamEvents(tunneled);
  expect(await relay.next()).toMatchObject({
    type: "fleet-snapshot",
    snapshot: { hosts: [{ local: true, webTarget: { relayUsername: "hub" } }] },
  });
  await relay.reader.cancel();
  // Without a password nobody could log in through that relay username.
  await hub.remote.clearCredentials();
  expect(hub.remote.getRelayConfig()).not.toBeNull();
  const { host } = inboxSchema.parse(
    await hub.router.read("inbox", SUPERUSER, { serverId: hub.id }),
  );
  expect(host.relayUsername).toBeUndefined();
  const invitation = await pair(hub, peer);
  const serverId = peer.id;
  const create = receiptSchema.parse(
    await hub.router.read("createSession", SUPERUSER, {
      serverId,
      launch: {
        id: "supervisor",
        launchId: "launch-id",
        management: true,
        peerAccess: true,
        peerGrantId: hub.manager.agentAccess().grantId,
      },
      body: {
        requestId: "fleet-inbox-create",
        projectId: peer.projectId,
        provider: "claude",
        prompt: "Inspect",
      },
    }),
  );
  const sessionId = await vi.waitFor(async () => {
    const receipt = receiptSchema.parse(
      await hub.router.read("receipt", SUPERUSER, {
        serverId,
        receiptId: create.id,
        ownerAuthenticated: true,
      }),
    );
    expect(receipt.state).toBe("accepted");
    return receipt.sessionId!;
  });
  const process = peer.instance.supervisor.getProcessForSession(sessionId)!;
  const approval = process.handleToolApproval(
    "Bash",
    { command: "echo fixture" },
    { signal: new AbortController().signal, permissionMode: "default" },
  );
  const requestId = process.getPendingInputRequest()!.id;
  await vi.waitFor(async () => {
    const data = await hub.snapshot();
    expect(data.needsAttention).toContainEqual(
      expect.objectContaining({
        sessionId,
        serverId,
        pendingRequestId: requestId,
        createdBy: {
          serverId: hub.id,
          sessionId: "supervisor",
          trust: "peer-attested",
        },
      }),
    );
    expect(data.parents?.[hub.id + ":supervisor"]).toMatchObject({
      sessionId: "supervisor",
      serverId: hub.id,
    });
  });
  const path = `servers/${serverId}/sessions/${sessionId}/requests`;
  expect(await (await hub.request(path)).json()).toMatchObject({
    items: [{ id: requestId, canRespond: true }],
  });
  const respond = () =>
    hub.request(path + "/" + requestId + "/response", { response: "approve" });
  const receipt = await (await respond()).json();
  expect(receipt).toMatchObject({
    kind: "respond",
    sessionId,
    destinationServerId: serverId,
  });
  expect(JSON.stringify(receipt)).not.toContain(invitation.credentialId);
  expect((await approval).behavior).toBe("allow");
  expect(await (await respond()).json()).toMatchObject({
    id: receipt.id,
    state: "accepted",
  });
  const deny = process.handleToolApproval(
    "Bash",
    { command: "echo another" },
    { signal: new AbortController().signal, permissionMode: "default" },
  );
  const pending = process.getPendingInputRequest()!.id;
  const local = `servers/self/sessions/${sessionId}/requests`;
  expect(await (await peer.request(local)).json()).toMatchObject({
    items: [{ id: pending }],
  });
  const result = await peer.request(local + "/" + pending + "/response", {
    response: "deny",
  });
  expect(result.status).toBe(200);
  expect((await deny).behavior).toBe("deny");
});
