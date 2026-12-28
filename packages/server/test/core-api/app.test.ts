import { serve } from "@hono/node-server";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { AuthService } from "../../src/auth/AuthService.js";
import { ProjectMetadataService } from "../../src/metadata/ProjectMetadataService.js";
import { LimitedUsersService } from "../../src/auth/LimitedUsersService.js";
import { SESSION_COOKIE_NAME } from "../../src/auth/routes.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { seedTestCatalog } from "../utils/session-catalog.js";
import { AUTHENTICATED_SRP_TRANSPORT } from "../../src/middleware/authenticated-transport.js";
import { WS_INTERNAL_AUTHENTICATED } from "../../src/middleware/internal-auth.js";
import { createApp } from "../setup/create-app.js";
import type { AppResult } from "../../src/app.js";
import { PeerAccessManager } from "../../src/peer-api/manager.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { readServerIdentity } from "../../src/core-api/server-identity.js";
import { randomUUID } from "node:crypto";
import {
  EventBus,
  type SessionMetadataChangedEvent,
} from "../../src/watcher/EventBus.js";

import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";
import { apiCommand } from "../support/api-command-request.js";

it("uses the production authentication and catalog for direct reads, SRP reads, account switching and resume", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ya-v0-app-"));
  let instance: AppResult | undefined;
  try {
    const auth = new AuthService({
      dataDir,
      cookieSecret: "fixture-only-cookie-secret",
    });
    const limited = new LimitedUsersService({ dataDir });
    const settings = new ServerSettingsService({ dataDir });
    await Promise.all([
      auth.initialize(),
      limited.initialize(),
      settings.initialize(),
    ]);
    await auth.enableAuth("fixture-only-password");
    await settings.updateSettings({
      limitedUsersEnabled: true,
      agentApiManagementEnabled: true,
    });
    await mkdir(join(dataDir, "visible"));
    const visible = toUrlProjectId(join(dataDir, "visible")),
      privateId = toUrlProjectId(join(dataDir, "private"));
    await limited.create({
      username: "reader",
      password: "fixture-only-password",
      viewProjects: [visible],
    });
    await seedTestCatalog(dataDir, [
      {
        catalogFamily: "claude",
        storeKey: "fixture",
        scan: async () => ({
          sourceVersion: "fixture",
          rows: [visible, privateId].map((projectId, index) => ({
            catalogFamily: "claude" as const,
            storeKey: "fixture",
            sessionId: `session-${index}`,
            projectId,
            projectPath: join(dataDir, index ? "private" : "visible"),
            projectIdentityKey: projectId,
            updatedAt: "2026-10-30T00:00:00Z",
            title: index ? "private title" : "visible title",
            fidelity: "head" as const,
            sourceVersion: "fixture",
            location: {
              kind: "file" as const,
              path: join(dataDir, `not-read-${index}.jsonl`),
            },
          })),
        }),
      },
    ]);
    const projects = new ProjectMetadataService({ dataDir });
    await projects.initialize();
    await projects.addProject(visible, join(dataDir, "visible"));
    const metadata = createTestSessionMetadataService(dataDir);
    await metadata.initialize();
    await metadata.setProvider("session-0", "claude");
    const savedLabels = {
      labels: ["triage"],
      inboxVisibility: "attention-only" as const,
    };
    await metadata.updateMetadata("session-0", savedLabels);
    instance = createApp({
      provider: new ScriptedClaudeProvider(),
      dataDir,
      projectsDir: join(dataDir, "empty-projects"),
      authService: auth,
      limitedUsersService: limited,
      sessionMetadataService: metadata,
      projectMetadataService: projects,
      serverSettingsService: settings,
      externalSessionsEnabled: false,
    });
    expect((await instance.app.request("/v0")).status).toBe(401);
    const cookie = `${SESSION_COOKIE_NAME}=${await auth.createSession("fixture", "reader")}`;
    const discovery = await instance.app.request("/v0", {
      headers: { Cookie: cookie },
    });
    expect(discovery.status).toBe(200);
    const { serverId } = await discovery.json();
    expect(serverId).toMatch(/^[0-9a-f-]{36}$/);
    const listener = serve({
      fetch: instance.app.fetch,
      hostname: "127.0.0.1",
      port: 0,
    });
    try {
      if (!listener.listening)
        await new Promise<void>((resolve, reject) => {
          listener.once("listening", resolve);
          listener.once("error", reject);
        });
      const address = listener.address();
      if (!address || typeof address === "string")
        throw new Error("Missing fixture port");
      const response = await fetch(`http://127.0.0.1:${address.port}/v0/me`, {
        headers: { Cookie: cookie },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        principal: { kind: "limited", username: "reader" },
        session: null,
      });
    } finally {
      await new Promise<void>((resolve, reject) =>
        listener.close((error) => (error ? reject(error) : resolve())),
      );
    }

    for (const transport of ["direct", "srp"] as const) {
      const headers: Record<string, string> =
        transport === "direct" ? { Cookie: cookie } : {};
      const env =
        transport === "srp"
          ? {
              [WS_INTERNAL_AUTHENTICATED]: true,
              [AUTHENTICATED_SRP_TRANSPORT]: {
                kind: "srp" as const,
                username: "reader",
                principal: { kind: "limited" as const },
                sessionId: "fixture",
              },
            }
          : undefined;
      const response = await instance.app.request(
        `/v0/servers/${serverId}/sessions?limit=1`,
        { headers },
        env,
      );
      expect(response.status).toBe(200);
      expect((await response.json()).items).toMatchObject([
        { id: "session-0", title: "visible title", ...savedLabels },
      ]);
      expect(
        (
          await instance.app.request(
            `/v0/servers/${serverId}/sessions/session-1`,
            { headers },
            env,
          )
        ).status,
      ).toBe(404);
      expect(
        (await instance.app.request("/v0/me", { headers }, env)).status,
      ).toBe(200);
    }
    expect(
      (
        await instance.app.request(`/v0/servers/${serverId}/sessions`, {
          method: "POST",
          headers: { Cookie: cookie, "X-Yep-Anywhere": "true" },
        })
      ).status,
    ).toBe(403);

    const switchPath = `/v0/servers/${serverId}/sessions/session-0/router-account`;
    const command = apiCommand({
      requestId: "production-switch-001",
      direct: true,
    });
    const switchAs = (cookie: string) =>
      instance!.app.request(switchPath, {
        ...command,
        method: "POST",
        headers: {
          ...command.headers,
          Cookie: cookie,
          "X-Yep-Anywhere": "true",
        },
      });
    expect((await switchAs(cookie)).status).toBe(403);
    const operatorCookie = `${SESSION_COOKIE_NAME}=${await auth.createSession("fixture")}`;
    const switched = await switchAs(operatorCookie);
    expect(switched.status).toBe(202);
    const { id } = await switched.json();
    const receipt = await instance.app.request(
      `/v0/servers/${serverId}/receipts/${id}`,
      { headers: { Cookie: operatorCookie } },
    );
    expect(await receipt.json()).toMatchObject({
      kind: "switchRouterAccount",
      state: "accepted",
      result: { routerBinding: null },
    });

    const resumePath = `/v0/servers/${serverId}/sessions/session-0/resume`;
    const resume = apiCommand({
      requestId: "production-resume-001",
      prompt: "Continue",
    });
    const resumeAs = (cookie: string) =>
      instance!.app.request(resumePath, {
        ...resume,
        method: "POST",
        headers: {
          ...resume.headers,
          Cookie: cookie,
          "X-Yep-Anywhere": "true",
        },
      });
    expect((await resumeAs(cookie)).status).toBe(403);
    const resumed = await resumeAs(operatorCookie);
    expect(resumed.status, await resumed.clone().text()).toBe(202);
    const admitted = await resumed.json();
    expect(admitted).toMatchObject({
      kind: "resumeSession",
      projectId: visible,
      sessionId: "session-0",
      requestedSessionId: "session-0",
    });
    await vi.waitFor(async () => {
      const response = await instance!.app.request(
        `/v0/servers/${serverId}/receipts/${admitted.id}`,
        { headers: { Cookie: operatorCookie } },
      );
      expect(await response.json()).toMatchObject({ state: "accepted" });
    });
    const detail = await instance.app.request(
      `/v0/servers/${serverId}/sessions/session-0`,
      { headers: { Cookie: operatorCookie } },
    );
    expect(await detail.json()).toMatchObject(savedLabels);
  } finally {
    await instance?.disposeSessionReaders();
    closeTestDiscoveryDatabases();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("requires actual owner proof for peer administration even on an auth-disabled production app", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ya-peer-owner-app-"));
  const database = new DiscoverySqliteService({ dataDir });
  const manager = new PeerAccessManager(
    readServerIdentity(database.getDatabase()),
    dataDir,
  );
  let instance: AppResult | undefined;
  try {
    await manager.initialize();
    const auth = new AuthService({ dataDir });
    await auth.initialize();
    instance = createApp({
      provider: new ScriptedClaudeProvider(),
      dataDir,
      discoverySqlite: database,
      peerAccess: manager,
      authService: auth,
      authDisabled: true,
      projectsDir: join(dataDir, "empty-projects"),
      externalSessionsEnabled: false,
    });
    expect((await instance.app.request("/v0/me")).status).toBe(200);
    expect((await instance.app.request("/api/peers")).status).toBe(403);
    const path = "/api/peers/incoming",
      body = {
        sourceServerId: randomUUID(),
        projects: [],
        operations: ["server"],
        expiresAt: Date.now() + 60_000,
      };
    const headers = {
      "X-Yep-Anywhere": "true",
      "Content-Type": "application/json",
    };
    expect(
      (
        await instance.app.request(path, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(403);
    const ownerHeaders = {
      ...headers,
      Cookie: `${SESSION_COOKIE_NAME}=${await auth.createSession("fixture")}`,
    };
    const issued = await instance.app.request(path, {
      method: "POST",
      headers: ownerHeaders,
      body: JSON.stringify(body),
    });
    expect(issued.status).toBe(201);
    const invitation = await issued.json();
    expect(invitation.secret).toBeTruthy();
    const listed = await instance.app.request("/api/peers", {
      headers: ownerHeaders,
    });
    expect(listed.status).toBe(200);
    const text = await listed.text();
    expect(text).not.toContain(invitation.secret);
    expect(JSON.parse(text).incoming).toMatchObject([
      { sourceServerId: body.sourceServerId, generation: 1 },
    ]);
    expect(
      (
        await instance.app.request(path, {
          method: "POST",
          headers: ownerHeaders,
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(409);
    const rotation = {
      projects: [],
      operations: ["server"],
      expiresAt: Date.now() + 60_000,
    };
    const rotated = await instance.app.request(
      `${path}/${invitation.credentialId}/rotate`,
      { method: "POST", headers: ownerHeaders, body: JSON.stringify(rotation) },
    );
    expect(rotated.status).toBe(201);
    expect((await rotated.json()).generation).toBe(2);
    expect(
      (
        await instance.app.request(`${path}/${invitation.credentialId}`, {
          method: "DELETE",
          headers: ownerHeaders,
        })
      ).status,
    ).toBe(204);
    expect(manager.publicState().incoming).toEqual([]);
  } finally {
    await instance?.disposeSessionReaders();
    await manager.close();
    database.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

it("creates and patches session labels and visibility through the production HTTP routes", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "ya-session-labels-api-"));
  const bus = new EventBus();
  const changes: SessionMetadataChangedEvent[] = [];
  const waitChanges: { sessionId: string }[] = [];
  const unsubscribe = bus.subscribe((event) => {
    if (event.type === "session-metadata-changed") changes.push(event);
    if (event.type === "session-waits-changed") waitChanges.push(event);
  });
  let instance: AppResult | undefined;
  try {
    const projectPath = join(dataDir, "visible");
    const projectId = toUrlProjectId(projectPath);
    await mkdir(projectPath);
    const projects = new ProjectMetadataService({ dataDir });
    const metadata = createTestSessionMetadataService(dataDir);
    const settings = new ServerSettingsService({ dataDir });
    await Promise.all([
      projects.initialize(),
      metadata.initialize(),
      settings.initialize(),
    ]);
    await projects.addProject(projectId, projectPath);
    await settings.updateSettings({ agentApiManagementEnabled: true });
    await seedTestCatalog(dataDir, []);
    instance = createApp({
      provider: new ScriptedClaudeProvider(),
      dataDir,
      projectsDir: join(dataDir, "empty-projects"),
      sessionMetadataService: metadata,
      projectMetadataService: projects,
      serverSettingsService: settings,
      eventBus: bus,
      authDisabled: true,
      externalSessionsEnabled: false,
    });
    const { app } = instance;
    const server = "/v0/servers/self";
    const sessions = `${server}/sessions`;
    expect(await (await app.request("/api/version")).json()).toMatchObject({
      capabilities: expect.arrayContaining(["session-labels"]),
    });
    expect(
      await (await app.request(`${server}/capabilities`)).json(),
    ).toMatchObject({
      sessionLabels: true,
      sessionLabelFilter: true,
    });
    const help = await app.request("/v0/help?operation=createSession");
    expect(await help.text()).toContain("inboxVisibility");
    const schema = await app.request("/v0/schema?operation=createSession");
    expect(schema.status).toBe(200);
    expect(await schema.json()).toMatchObject({
      paths: {
        "/v0/servers/{serverId}/sessions": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    properties: {
                      labels: { type: "array", items: { type: "string" } },
                      inboxVisibility: {
                        enum: ["default", "active-only", "attention-only"],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const create = (requestId: string, fields: Record<string, unknown>) => {
      const command = apiCommand({
        requestId,
        projectId,
        provider: "claude",
        prompt: "Review pending work",
        ...fields,
      });
      return app.request(sessions, {
        ...command,
        method: "POST",
        headers: { ...command.headers, "X-Yep-Anywhere": "true" },
      });
    };
    for (const [index, invalid] of [
      { labels: ["valid", 1] },
      { labels: ["invalid label"] },
      { labels: Array.from({ length: 17 }, (_, i) => `label-${i}`) },
      { inboxVisibility: "hidden" },
    ].entries()) {
      expect((await create(`bad-labels-${index}`, invalid)).status).toBe(400);
    }
    const launch = await create("with-labels", {
      labels: [...Array<string>(17).fill(" Review "), " review ", " Agent "],
      inboxVisibility: "active-only",
    });
    expect(launch.status, await launch.clone().text()).toBe(202);
    const receipt = await launch.json();
    const sessionId = await vi.waitFor(async () => {
      const response = await app.request(`${server}/receipts/${receipt.id}`);
      const settled = await response.json();
      expect(settled).toMatchObject({
        state: "accepted",
        sessionId: expect.any(String),
      });
      return settled.sessionId as string;
    });
    const expected = {
      id: sessionId,
      labels: ["review", "agent"],
      inboxVisibility: "active-only",
    };
    expect(await (await app.request(sessions)).json()).toMatchObject({
      items: [expected],
    });
    const readDetail = async () => {
      const response = await app.request(`${sessions}/${sessionId}`);
      expect(response.status).toBe(200);
      return response.json();
    };
    expect(await readDetail()).toMatchObject(expected);

    const patch = (fields: Record<string, unknown>) =>
      app.request(`/api/sessions/${sessionId}/metadata`, {
        method: "PUT",
        headers: {
          "Content-Type": "application/json",
          "X-Yep-Anywhere": "true",
        },
        body: JSON.stringify(fields),
      });
    const initialChanges = changes.length;
    expect((await patch({ labels: 9, inboxVisibility: null })).status).toBe(
      400,
    );
    expect((await patch({ labels: [], inboxVisibility: "quiet" })).status).toBe(
      400,
    );
    expect(changes).toHaveLength(initialChanges);
    expect(await readDetail()).toMatchObject(expected);
    expect(
      (
        await patch({
          labels: [" Later ", "later"],
          inboxVisibility: "attention-only",
        })
      ).status,
    ).toBe(200);
    expect(changes.at(-1)).toMatchObject({
      sessionId,
      labels: ["later"],
      inboxVisibility: "attention-only",
    });
    expect(await readDetail()).toMatchObject({
      labels: ["later"],
      inboxVisibility: "attention-only",
    });

    expect(
      (await patch({ labels: [], inboxVisibility: "default" })).status,
    ).toBe(200);
    expect(changes.at(-1)).toMatchObject({
      sessionId,
      labels: null,
      inboxVisibility: null,
    });
    const cleared = await readDetail();
    expect(cleared).not.toHaveProperty("labels");
    expect(cleared).not.toHaveProperty("inboxVisibility");
    expect((await patch({ title: "Updated" })).status).toBe(200);
    expect(changes.at(-1)?.labels).toBeUndefined();
    expect(changes.at(-1)?.inboxVisibility).toBeUndefined();

    // Waits come from the profile's own store and announce themselves.
    const command = apiCommand({
      requestId: "production-wait",
      source: "agentctl",
      label: "Nightly run",
    });
    const wait = await app.request(`${sessions}/${sessionId}/waits`, {
      ...command,
      method: "POST",
      headers: { ...command.headers, "X-Yep-Anywhere": "true" },
    });
    expect(wait.status, await wait.clone().text()).toBe(202);
    expect(waitChanges).toMatchObject([{ sessionId }]);
    expect(await readDetail()).toMatchObject({
      pendingWaitCount: 1,
      pendingWaits: [{ label: "Nightly run" }],
    });
    expect(await (await app.request(sessions)).json()).toMatchObject({
      items: [{ id: sessionId, pendingWaitCount: 1 }],
    });
    expect(
      await (await app.request(`${server}/capabilities`)).json(),
    ).toMatchObject({ sessionWaits: true });
  } finally {
    unsubscribe();
    await instance?.disposeSessionReaders();
    closeTestDiscoveryDatabases();
    await rm(dataDir, { recursive: true, force: true });
  }
});
