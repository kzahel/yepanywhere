import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId, type InboxItem } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { receiptSchema } from "../../src/core-api/command-contracts.js";
import { inboxSchema, inboxFollowSchema } from "../../src/core-api/inbox.js";
import { readServerIdentity } from "../../src/core-api/server-identity.js";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { PeerAccessManager } from "../../src/peer-api/manager.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { createApp } from "../setup/create-app.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import {
  localCreator,
  recordCreation,
} from "../utils/created-session-facts.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";
import { protectedProfile } from "./peer-fixture.js";

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function targetProfile() {
  const dataDir = await mkdtemp(join(tmpdir(), "peer-inbox-"));
  cleanup.push(
    () => rm(dataDir, { recursive: true, force: true }),
    closeTestDiscoveryDatabases,
  );
  const database = new DiscoverySqliteService({ dataDir });
  cleanup.push(() => database.close());
  const db = database.getDatabase();
  const serverId = readServerIdentity(db);
  const manager = new PeerAccessManager(serverId, dataDir);
  await manager.initialize();
  cleanup.push(() => manager.close());
  const bus = new EventBus();
  const metadata = createTestSessionMetadataService(dataDir);
  const settings = new ServerSettingsService({ dataDir });
  const projects = new ProjectMetadataService({ dataDir });
  await Promise.all([
    metadata.initialize(),
    settings.initialize(),
    projects.initialize(),
  ]);
  await settings.updateSettings({ agentApiManagementEnabled: true });
  const projectPath = join(dataDir, "visible");
  const projectId = toUrlProjectId(projectPath);
  await mkdir(projectPath);
  await projects.addProject(projectId, projectPath);
  const now = Date.now();
  const rows = [
    "listed",
    "parent",
    "hidden",
    "cross",
    "private-parent",
    "private-hidden",
    ...Array.from({ length: 22 }, (_, i) => `private-${i}`),
  ];
  const projectsDir = join(dataDir, "history");
  const privatePath = join(dataDir, "private");
  await mkdir(privatePath);
  for (const cwd of [projectPath, privatePath])
    await mkdir(join(projectsDir, claudeCwdProjectDirectory(cwd)), {
      recursive: true,
    });
  await Promise.all(
    rows.map(async (sessionId) => {
      const cwd = sessionId.startsWith("private-") ? privatePath : projectPath;
      const old = sessionId.includes("parent") || sessionId.includes("hidden");
      const timestamp = new Date(
        now - (old ? 2 * 86400000 : cwd === projectPath ? 60000 : 0),
      ).toISOString();
      const message = {
        sessionId,
        cwd,
        timestamp,
        type: "user",
        uuid: "msg-" + sessionId,
        message: { role: "user", content: sessionId },
      };
      await writeFile(
        join(projectsDir, claudeCwdProjectDirectory(cwd), sessionId + ".jsonl"),
        JSON.stringify(message) + "\n",
      );
    }),
  );
  for (const child of ["listed", "hidden", "private-hidden"])
    recordCreation(db, child, child, localCreator(db, "parent"));
  recordCreation(db, "cross", "cross", localCreator(db, "private-parent"));
  const instance = createApp({
    dataDir,
    discoverySqlite: database,
    peerAccess: manager,
    provider: new ScriptedClaudeProvider(),
    projectsDir,
    getCatalogFamilies: () => ["claude"],
    sessionMetadataService: metadata,
    projectMetadataService: projects,
    serverSettingsService: settings,
    eventBus: bus,
    authDisabled: true,
    externalSessionsEnabled: false,
  });
  cleanup.push(() => instance.disposeSessionReaders());
  if (!(instance.sessionCatalog instanceof RetainedSessionCollections))
    throw new Error("Expected production session catalog");
  await instance.sessionCatalog.refresh();
  const server = createServer();
  server.on("upgrade", (request, socket, head) => {
    if (!manager.handleUpgrade(request, socket, head)) socket.destroy();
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
  return {
    app: instance.app,
    manager,
    bus,
    projectId,
    serverId,
    route: { kind: "direct", url: `ws://127.0.0.1:${address.port}/peer/ws` },
  };
}

it("scopes protected snapshots before caps, follows a target change and preserves the attested launch across hosts", async () => {
  const source = await protectedProfile(cleanup);
  const { app, manager, bus, projectId, serverId, route } =
    await targetProfile();
  const operations = [
    "inbox",
    "followInbox",
    "session",
    "createSession",
    "receipt",
  ];
  const invitation = await manager.issue({
    sourceServerId: source.id,
    projects: [projectId],
    operations,
    acknowledgeExecutionAuthority: "server-account",
    expiresAt: Date.now() + 600_000,
  });
  await source.manager.importOutgoing({
    invitation,
    route,
    operations,
    allowAgentSessions: true,
  });
  const reverse = await source.manager.issue({
    sourceServerId: serverId,
    projects: ["p"],
    operations: ["projects"],
    expiresAt: Date.now() + 600_000,
  });
  await manager.importOutgoing(
    { invitation: reverse, route: source.route, operations: ["projects"] },
    undefined,
    undefined,
    {
      serverId: source.id,
      hostname: "launcher",
      os: "linux",
      architecture: "x64",
      icon: "L",
    },
    "Control",
  );
  const read = async () =>
    inboxSchema.parse(await source.read("inbox", { serverId }));
  const self = await app.request("/v0/servers/self/inbox");
  expect(self.headers.get("cache-control")).toBe("no-store");
  const unfiltered = inboxSchema.parse(await self.json());
  expect(unfiltered.recentActivity).toHaveLength(20);
  expect(
    unfiltered.recentActivity.every((r) => r.sessionId.startsWith("private-")),
  ).toBe(true);
  const initial = await read();
  expect(initial.host).toMatchObject({
    id: serverId,
    hostname: expect.any(String),
    health: {
      activeSessions: 0,
      nproc: expect.any(Number),
      memAvailGiB: expect.any(Number),
    },
  });
  expect(initial.host).not.toHaveProperty("relayUsername");
  expect(initial.recentActivity).toMatchObject([
    { sessionId: "cross" },
    { sessionId: "listed", createdBySessionId: "parent" },
  ]);
  expect(Object.keys(initial.parents ?? {})).toEqual(["parent"]);
  expect(initial.hiddenChildCounts).toEqual({ parent: 1 });
  expect(JSON.stringify(initial)).not.toContain("private-");
  const subscribers = bus.subscriberCount;
  const pending = source.read("followInbox", {
    serverId,
    query: { cursor: String(initial.revision) },
  });
  await vi.waitFor(() =>
    expect(bus.subscriberCount).toBeGreaterThan(subscribers),
  );
  bus.emit({
    type: "session-metadata-changed",
    sessionId: "listed",
    timestamp: new Date().toISOString(),
  });
  const update = inboxFollowSchema.parse(await pending);
  expect(update.changed).toBe(true);
  expect(update.revision).toBeGreaterThan(initial.revision);
  expect(update).toMatchObject({
    inbox: { revision: update.revision, hiddenChildCounts: { parent: 1 } },
  });
  expect(JSON.stringify(update)).not.toContain("private-");
  expect(bus.subscriberCount).toBe(subscribers);
  const creation = receiptSchema.parse(
    await source.read("createSession", {
      serverId,
      launch: {
        id: "listed",
        launchId: "launch-id",
        management: true,
        peerAccess: true,
        peerGrantId: source.manager.agentAccess().grantId,
      },
      body: {
        requestId: "peer-inbox-create",
        projectId,
        provider: "claude",
        prompt: "Inspect",
      },
    }),
  );
  const sessionId = await vi.waitFor(async () => {
    const receipt = receiptSchema.parse(
      await source.read("receipt", { serverId, receiptId: creation.id }),
    );
    expect(receipt.state).toBe("accepted");
    return receipt.sessionId!;
  });
  const expected = {
    serverId: source.id,
    sessionId: "listed",
    serverLabel: "Control",
    serverHostname: "launcher",
    serverIcon: "L",
    directUrl: source.route.url.replace("ws:", "http:").replace("/peer/ws", ""),
  };
  const check = (row: InboxItem | undefined) => {
    expect(row?.createdByPeer).toEqual(expected);
    expect(row).not.toHaveProperty("createdBySessionId");
  };
  const local = await (
    await app.request(`/api/inbox?summaryMode=retained&projectId=${projectId}`)
  ).json();
  check(
    [...local.active, ...local.recentActivity].find(
      (r) => r.sessionId === sessionId,
    ),
  );
  const peer = await read();
  check(
    [...peer.active, ...peer.recentActivity].find(
      (r) => r.sessionId === sessionId,
    ),
  );
  const detail = await app.request(
    `/api/projects/${projectId}/sessions/${sessionId}`,
  );
  expect(detail.status).toBe(200);
  check((await detail.json()).session);

  // Only the selected route is a hint. Neither SRP login nor registration proof belongs here.
  const replace = async (
    route:
      | typeof source.route
      | { kind: "relay"; username: string; url: string },
  ) =>
    manager.store.importOutgoing(
      {
        route,
        invitation: reverse,
        operations: ["projects"],
        replace: true,
        allowAgentSessions: false,
      },
      manager.store.currentRevision(),
    );
  await replace({ kind: "direct", url: "wss://test.example:8443/peer/ws" });
  expect(manager.creatorPeerMetadata(source.id)?.directUrl).toBe(
    "https://test.example:8443",
  );
  await replace({
    kind: "relay",
    url: "wss://relay.example/ws",
    username: "peer-launcher",
  });
  expect(manager.creatorPeerMetadata(source.id)).toEqual({
    serverLabel: "Control",
    serverHostname: "launcher",
    serverIcon: "L",
    relayUsername: "peer-launcher",
  });
  await manager.store.revokeOutgoing(source.id);
  expect(manager.creatorPeerMetadata(source.id)).toEqual({
    serverLabel: "Control",
    serverHostname: "launcher",
    serverIcon: "L",
  });
});
