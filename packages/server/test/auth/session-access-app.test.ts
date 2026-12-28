import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type RelayResponse,
  toUrlProjectId,
  type YepMessage,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "hono";
import type { AppOptions, AppResult } from "../../src/app.js";
import { AuthService } from "../../src/auth/AuthService.js";
import { LimitedUsersService } from "../../src/auth/LimitedUsersService.js";
import { SESSION_COOKIE_NAME } from "../../src/auth/routes.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import type { WSAdapter } from "../../src/routes/ws-relay-connection-state.js";
import { createConnectionState } from "../../src/routes/ws-relay-connection-lifecycle.js";
import { handleRequest } from "../../src/routes/ws-relay-handlers.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { seedTestCatalog } from "../utils/session-catalog.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import type { SessionSeenEvent } from "../../src/watcher/EventBus.js";
import { createApp } from "../setup/create-app.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";

/**
 * Session-scoped limited-user decisions read the session catalog the app
 * itself keeps, through `createApp`: an idle session with no process and no
 * pinned project resolves to its project, the join-freshness rule sees its
 * real last activity, and a join needs the sandbox its last launch recorded.
 * topics/limited-users.md § Delivery v1 — Freshness, Authorization.
 */
describe("limited-user session access through the app's session catalog", () => {
  const projectPath = "/home/user/granted";
  const projectId = toUrlProjectId(projectPath);
  const otherProjectId = toUrlProjectId("/home/user/other");
  const sessionId = "idle-session";
  // Idle sessions the superuser left behind, none of them running now.
  const minutesAgo = (minutes: number) =>
    new Date(Date.now() - minutes * 60 * 1000).toISOString();
  const seededSessions = [
    // Well past Claude's believed 60-minute cache-warm window.
    { sessionId, lastActivity: minutesAgo(180), sandboxed: true },
    {
      sessionId: "fresh-sandboxed",
      lastActivity: minutesAgo(1),
      sandboxed: true,
    },
    {
      sessionId: "fresh-unsandboxed",
      lastActivity: minutesAgo(1),
      sandboxed: false,
    },
    {
      sessionId: "fresh-firewall-off",
      lastActivity: minutesAgo(1),
      sandboxed: true,
      networkFirewall: false,
    },
  ];

  let testDir: string;
  let instance: AppResult;
  let limitedUsersService: LimitedUsersService;
  let limitedCookie: string;
  let starterCookie: string;
  let viewerCookie: string;
  let strangerCookie: string;

  beforeEach(async () => {
    testDir = join(tmpdir(), `session-access-app-${randomUUID()}`);
    const dataDir = join(testDir, "data");
    const projectsDir = join(testDir, "claude");
    const encodedPath = projectPath.replace(/[/\\:]/g, "-");
    await mkdir(dataDir, { recursive: true });
    await mkdir(join(projectsDir, "localhost", encodedPath), {
      recursive: true,
    });
    const sessionMetadataService = createTestSessionMetadataService(dataDir);
    await sessionMetadataService.initialize();
    for (const seeded of seededSessions) {
      await writeFile(
        join(
          projectsDir,
          "localhost",
          encodedPath,
          `${seeded.sessionId}.jsonl`,
        ),
        `${JSON.stringify({
          type: "user",
          cwd: projectPath,
          sessionId: seeded.sessionId,
          uuid: `${seeded.sessionId}-prompt`,
          timestamp: seeded.lastActivity,
          message: { role: "user", content: "Hello" },
        })}\n`,
      );
      if (seeded.sandboxed) {
        await sessionMetadataService.setSessionSandbox(seeded.sessionId, {
          level: "project-write",
          networkFirewall: seeded.networkFirewall,
          projectPath,
          projectId,
        });
      }
    }

    // The durable catalog a previous run left behind.
    const rows: SessionCatalogRow[] = seededSessions.map((seeded) => ({
      catalogFamily: "claude",
      storeKey: "seed",
      sessionId: seeded.sessionId,
      projectId,
      projectPath,
      projectIdentityKey: projectPath,
      updatedAt: seeded.lastActivity,
      fidelity: "head",
      sourceVersion: "v1",
      location: { kind: "provider", recordId: seeded.sessionId },
    }));
    await seedTestCatalog(dataDir, [
      {
        catalogFamily: "claude",
        storeKey: "seed",
        scan: async () => ({ sourceVersion: "v1", rows }),
      },
    ]);

    const authService = new AuthService({
      dataDir,
      cookieSecret: "session-access-app-secret",
    });
    await authService.initialize();
    await authService.enableAuth("superuser-password");
    limitedCookie = `${SESSION_COOKIE_NAME}=${await authService.createSession("bob", "bob")}`;

    limitedUsersService = new LimitedUsersService({ dataDir });
    await limitedUsersService.initialize();
    await limitedUsersService.create({
      username: "bob",
      password: "correct-horse-battery",
      joinProjects: [projectId],
      joinStaleOffsetMinutes: 0,
    });
    // Carol started the cold session herself and may start new ones here.
    starterCookie = `${SESSION_COOKIE_NAME}=${await authService.createSession("carol", "carol")}`;
    await limitedUsersService.create({
      username: "carol",
      password: "correct-horse-battery",
      newSessionProjects: [projectId],
      joinStaleOffsetMinutes: 0,
    });
    await sessionMetadataService.recordSessionCreator(sessionId, "carol");
    // Vera may only look; Sam has another project.
    viewerCookie = `${SESSION_COOKIE_NAME}=${await authService.createSession("vera", "vera")}`;
    await limitedUsersService.create({
      username: "vera",
      password: "correct-horse-battery",
      viewProjects: [projectId],
    });
    strangerCookie = `${SESSION_COOKIE_NAME}=${await authService.createSession("sam", "sam")}`;
    await limitedUsersService.create({
      username: "sam",
      password: "correct-horse-battery",
      newSessionProjects: [otherProjectId],
    });
    const serverSettingsService = new ServerSettingsService({ dataDir });
    await serverSettingsService.initialize();
    await serverSettingsService.updateSettings({ limitedUsersEnabled: true });

    instance = createApp({
      provider: new ScriptedClaudeProvider(),
      dataDir,
      projectsDir,
      getCatalogFamilies: () => ["claude"],
      authService,
      authDisabled: false,
      limitedUsersService,
      serverSettingsService,
      sessionMetadataService,
      // Mounts the upload routes. The answer stands in for the socket.
      upgradeWebSocket: ((createEvents: (c: Context) => unknown) =>
        (c: Context) => {
          createEvents(c);
          return c.text("upgraded");
        }) as unknown as AppOptions["upgradeWebSocket"],
    });
  });

  const readBoth = (
    headers: Record<string, string>,
    project = projectId,
    id = sessionId,
  ) => {
    const path = `/api/projects/${project}/sessions/${id}`;
    const all = {
      "X-Yep-Anywhere": "true",
      "Content-Type": "application/json",
      ...headers,
    };
    return Promise.all([
      instance.app.request(path, { headers: all }),
      instance.app.request(`${path}/messages/hydrate`, {
        method: "POST",
        headers: all,
        body: JSON.stringify({ messageIds: [`${sessionId}-prompt`] }),
      }),
    ]);
  };

  const postTurn = (id: string) =>
    instance.app.request(`/api/sessions/${id}/messages`, {
      method: "POST",
      headers: { Cookie: limitedCookie, "X-Yep-Anywhere": "true" },
    });

  it("refuses a turn to a fresh session that runs outside the sandbox", async () => {
    const response = await postTurn("fresh-unsandboxed");
    expect(response.status).toBe(403);
    expect(((await response.json()) as { reason?: string }).reason).toBe(
      "unsandboxed-session",
    );
  });

  it("refuses a turn to a fresh sandboxed session whose firewall is off", async () => {
    const response = await postTurn("fresh-firewall-off");
    expect(response.status).toBe(403);
    expect(((await response.json()) as { reason?: string }).reason).toBe(
      "unsandboxed-session",
    );
  });

  it("passes a turn to a fresh sandboxed session through to the route", async () => {
    // Allowed by the policy; the route itself answers that nothing is running.
    const response = await postTurn("fresh-sandboxed");
    expect(response.status).toBe(404);
    expect(((await response.json()) as { error?: string }).error).toBe(
      "No active process for session",
    );
  });

  it("hydrates messages for exactly the users who may read the session", async () => {
    // The session is cold and unsandboxed for a turn, but not for reading.
    for (const cookie of [viewerCookie, limitedCookie, starterCookie]) {
      const [detail, hydrated] = await readBoth({ Cookie: cookie });
      expect(detail.status).toBe(200);
      expect(hydrated.status).toBe(200);
      expect(await hydrated.json()).toEqual({
        messages: ((await detail.json()) as { messages: unknown[] }).messages,
        missingIds: [],
      });
    }
    // Naming the session under a project Sam may use changes nothing.
    for (const project of [projectId, otherProjectId]) {
      const [detail, hydrated] = await readBoth(
        { Cookie: strangerCookie },
        project,
      );
      expect([403, 404]).toContain(detail.status);
      expect(hydrated.status).toBe(detail.status);
      expect(await hydrated.text()).not.toContain("Hello");
    }
    // Neither an unknown login nor the credentials of agents and peers, which
    // reach only `/v0`, open an app route.
    const strangers: Record<string, string>[] = [
      { Cookie: `${SESSION_COOKIE_NAME}=x` },
      { Authorization: "Bearer yv0_owner-or-peer-token" },
    ];
    for (const headers of strangers) {
      const [detail, hydrated] = await readBoth(headers);
      expect(hydrated.status).toBe(detail.status);
      expect(hydrated.status).toBe(401);
    }
  });

  it("lets whoever started a session hydrate it after losing the project", async () => {
    await limitedUsersService.update("carol", { newSessionProjects: [] });
    const [detail, hydrated] = await readBoth({ Cookie: starterCookie });
    expect(detail.status).toBe(200);
    expect(await hydrated.json()).toEqual({
      messages: ((await detail.json()) as { messages: unknown[] }).messages,
      missingIds: [],
    });
    // The project itself is closed to her now.
    const [other, otherHydrated] = await readBoth(
      { Cookie: starterCookie },
      projectId,
      "fresh-sandboxed",
    );
    expect(other.status).toBe(404);
    expect(otherHydrated.status).toBe(404);
  });

  it("applies the same rules to a limited user connected through the relay", async () => {
    const send = async (username: string | null, path: string) => {
      const connection = createConnectionState({ transport: "relay" });
      if (username) {
        connection.authState = "authenticated";
        connection.connectionMode = "srp";
        connection.sessionKey = new Uint8Array(32).fill(7);
        connection.srpPrincipal = { kind: "limited" };
        connection.requiresEncryptedMessages = true;
        connection.username = username;
        connection.sessionId = `remote-${username}`;
        connection.transportNonce = "nonce";
        connection.authenticationMethod = "srp-full";
      }
      const frames: YepMessage[] = [];
      const close = vi.fn();
      await handleRequest(
        {
          type: "request",
          id: randomUUID(),
          method: "POST",
          path,
          body: { messageIds: [`${sessionId}-prompt`] },
        },
        (frame) => frames.push(frame),
        { close, send: vi.fn(), isOpen: () => true } as unknown as WSAdapter,
        instance.app,
        "http://localhost",
        connection,
      );
      const response = frames.find((frame) => frame.type === "response");
      return { close, response: response as RelayResponse | undefined };
    };
    const hydrate = `/api/projects/${projectId}/sessions/${sessionId}/messages/hydrate`;
    expect((await send("vera", hydrate)).response).toMatchObject({
      status: 200,
      body: { messages: [{ uuid: `${sessionId}-prompt` }], missingIds: [] },
    });
    expect([403, 404]).toContain((await send("sam", hydrate)).response?.status);
    // A share's viewer connects without a login. Only public share paths are
    // served to one, and hydration is not among them.
    const share = await send(
      null,
      "/public-api/shares/sessions/secret/messages/hydrate",
    );
    expect(share.response?.status).toBe(404);
  });

  afterEach(async () => {
    await instance.disposeSessionReaders();
    closeTestDiscoveryDatabases();
    await rm(testDir, { recursive: true, force: true });
  });

  it("refuses a turn to an idle session whose last activity is cold", async () => {
    const response = await postTurn(sessionId);
    expect(response.status).toBe(403);
    expect(((await response.json()) as { reason?: string }).reason).toBe(
      "stale-session",
    );
  });

  it("holds the user who started a cold session to the cutoff, with a redirect", async () => {
    for (const path of [
      `/api/sessions/${sessionId}/messages`,
      `/api/projects/${projectId}/sessions/${sessionId}/resume`,
    ]) {
      const response = await instance.app.request(path, {
        method: "POST",
        headers: {
          Cookie: starterCookie,
          "X-Yep-Anywhere": "true",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ message: "what is a volcano?" }),
      });
      expect(response.status, path).toBe(403);
      expect(await response.json(), path).toMatchObject({
        reason: "stale-session",
        staleRedirect: "stale-handoff",
      });
    }
  });

  it("serves a session only under the project it belongs to", async () => {
    // Bob may join both projects, so only the pairing is wrong.
    await limitedUsersService.update("bob", {
      joinProjects: [projectId, otherProjectId],
    });
    const id = "fresh-sandboxed";
    const status = async (method: string, project: string, tail = "") =>
      (
        await instance.app.request(
          `/api/projects/${project}/sessions/${id}${tail}`,
          {
            method,
            headers: { Cookie: limitedCookie, "X-Yep-Anywhere": "true" },
          },
        )
      ).status;
    expect(await status("GET", projectId)).toBe(200);
    expect(await status("GET", projectId, "/agents")).toBe(200);
    for (const [method, tail] of [
      ["GET", ""],
      ["GET", "/agents"],
      ["GET", "/agents/child"],
      ["GET", "/upload/ws"],
      ["POST", "/messages/hydrate"],
      ["POST", "/sandbox-apps"],
    ] as const) {
      expect(
        await status(method, otherProjectId, tail),
        `${method} ${tail}`,
      ).toBe(404);
    }
    // A user who may start sessions in both cannot copy one across either.
    await limitedUsersService.update("bob", {
      newSessionProjects: [projectId, otherProjectId],
    });
    for (const action of ["fork", "clone", "stale-handoff", "resume"]) {
      expect(await status("POST", otherProjectId, `/${action}`), action).toBe(
        404,
      );
    }
  });

  it("opens a session's own subagent for a limited user, as its launch row links it", async () => {
    const dir = join(
      testDir,
      "claude",
      "localhost",
      projectPath.replace(/[/\\:]/g, "-"),
      "fresh-sandboxed",
      "subagents",
    );
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "agent-a1.jsonl"),
      `${JSON.stringify({
        type: "assistant",
        isSidechain: true,
        agentId: "a1",
        sessionId: "fresh-sandboxed",
        uuid: "child-answer",
        parentUuid: null,
        timestamp: minutesAgo(1),
        message: { role: "assistant", content: "Words of the child" },
      })}\n`,
    );
    const open = async (cookie: string, id: string) => {
      const response = await instance.app.request(
        `/api/projects/${projectId}/sessions/${id}/agents/a1`,
        { headers: { Cookie: cookie, "X-Yep-Anywhere": "true" } },
      );
      return {
        status: response.status,
        shown: (await response.text()).includes("Words of the child"),
      };
    };
    for (const cookie of [limitedCookie, viewerCookie])
      expect(await open(cookie, "fresh-sandboxed")).toEqual({
        status: 200,
        shown: true,
      });
    // Another session of the same project does not lead to it.
    expect((await open(limitedCookie, "fresh-unsandboxed")).shown).toBe(false);
    expect(await open(strangerCookie, "fresh-sandboxed")).toEqual({
      status: 404,
      shown: false,
    });
  });

  it("admits uploads only from a user who may join the session", async () => {
    const upload = async (
      username: string,
      cookie: string,
      project = projectId,
      id = "fresh-sandboxed",
    ) => {
      const http = await instance.app.request(
        `/api/projects/${project}/sessions/${id}/upload/ws`,
        { headers: { Cookie: cookie, "X-Yep-Anywhere": "true" } },
      );
      const socket = await instance.authorizeSubscription({
        username,
        target: { kind: "session-upload", projectId: project, sessionId: id },
      });
      return { http: http.status, body: await http.text(), socket };
    };
    expect(await upload("bob", limitedCookie)).toEqual({
      http: 200,
      body: "upgraded",
      socket: true,
    });

    expect(await upload("vera", viewerCookie)).toMatchObject({
      http: 403,
      socket: false,
    });
    expect(await upload("sam", strangerCookie)).toMatchObject({
      http: 404,
      body: '{"error":"Session not found"}',
      socket: false,
    });
    expect(await upload("bob", limitedCookie, otherProjectId)).toMatchObject({
      http: 404,
      body: '{"error":"Session not found"}',
      socket: false,
    });
    expect(
      await upload("bob", limitedCookie, projectId, "fresh-unsandboxed"),
    ).toMatchObject({ http: 403, socket: false });
  });

  it("keeps review submission and remote Git from a user who may start sessions", async () => {
    for (const path of [
      "review/submit",
      "git/check-remote",
      "git/pull",
      "git/push",
    ]) {
      const response = await instance.app.request(
        `/api/projects/${projectId}/${path}`,
        {
          method: "POST",
          headers: { Cookie: starterCookie, "X-Yep-Anywhere": "true" },
        },
      );
      expect(response.status, path).toBe(403);
    }
  });

  it("lets a user with a grant on its project subscribe to an idle session", async () => {
    await expect(
      instance.authorizeSubscription({
        username: "bob",
        target: { kind: "scoped", projectIds: [], sessionIds: [sessionId] },
      }),
    ).resolves.toBe(true);
    await expect(
      instance.authorizeSubscription({
        username: "bob",
        target: {
          kind: "scoped",
          projectIds: [],
          sessionIds: ["no-such-session"],
        },
      }),
    ).resolves.toBe(false);
  });

  it("shows an idle session's activity once the catalog has been read", async () => {
    const event: SessionSeenEvent = {
      type: "session-seen",
      sessionId,
      timestamp: new Date().toISOString(),
    };
    // The first event starts the catalog read rather than waiting on it.
    instance.activityEventForIdentity("bob", event);
    await vi.waitFor(() => {
      expect(instance.activityEventForIdentity("bob", event)).toEqual(event);
    });
  });
});
