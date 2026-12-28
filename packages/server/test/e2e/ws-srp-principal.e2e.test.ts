import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve, upgradeWebSocket } from "@hono/node-server";
import type { RelayHttpMethod } from "@yep-anywhere/shared";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket, { WebSocketServer } from "ws";
import { AuthService } from "../../src/auth/AuthService.js";
import { LimitedUsersService } from "../../src/auth/LimitedUsersService.js";
import { SESSION_COOKIE_NAME } from "../../src/auth/routes.js";
import { attachUnifiedUpgradeHandler } from "../../src/frontend/index.js";
import {
  RemoteAccessService,
  RemoteSessionService,
} from "../../src/remote-access/index.js";
import { createWsRelayRoutes } from "../../src/routes/ws-relay.js";
import { ServerSettingsService } from "../../src/services/ServerSettingsService.js";
import { UploadManager } from "../../src/uploads/manager.js";
import { EventBus } from "../../src/watcher/index.js";
import { createApp } from "../setup/create-app.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import { srpLogin, srpResume } from "../support/srp-client.js";

const PASSWORD = "correct-horse-battery";

/**
 * An SRP socket keeps the authority its proof established, and no other: a
 * name changing hands never promotes it, and a replaced password ends it.
 * topics/security.md § Authority Model.
 */
describe("SRP login authority over a live socket", () => {
  let testDir: string;
  let server: ReturnType<typeof serve>;
  let port: number;
  let ownerCookie: string;
  let authService: AuthService;
  let remoteAccess: RemoteAccessService;
  let remoteSessions: RemoteSessionService;
  const sockets = new Set<WebSocket>();

  beforeAll(async () => {
    testDir = join(tmpdir(), `ws-srp-principal-${randomUUID()}`);
    const dataDir = join(testDir, "data");
    await mkdir(dataDir, { recursive: true });
    authService = new AuthService({ dataDir, cookieSecret: "principal" });
    await authService.initialize();
    await authService.enableAuth("superuser-password");
    ownerCookie = `${SESSION_COOKIE_NAME}=${await authService.createSession("owner")}`;
    const limitedUsersService = new LimitedUsersService({ dataDir });
    await limitedUsersService.initialize();
    const serverSettingsService = new ServerSettingsService({ dataDir });
    await serverSettingsService.initialize();
    remoteAccess = new RemoteAccessService({ dataDir });
    await remoteAccess.initialize();
    remoteSessions = new RemoteSessionService({ dataDir });
    await remoteSessions.initialize();

    const eventBus = new EventBus();
    const { app, supervisor, authorizeSubscription, activityEventForIdentity } =
      createApp({
        provider: new ScriptedClaudeProvider(),
        projectsDir: testDir,
        eventBus,
        authService,
        authDisabled: false,
        limitedUsersService,
        serverSettingsService,
        remoteAccessService: remoteAccess,
        remoteSessionService: remoteSessions,
      });
    app.get(
      "/api/ws",
      createWsRelayRoutes({
        upgradeWebSocket,
        app,
        baseUrl: "http://localhost:0",
        supervisor,
        eventBus,
        uploadManager: new UploadManager({
          uploadsDir: join(testDir, "uploads"),
        }),
        remoteAccessService: remoteAccess,
        remoteSessionService: remoteSessions,
        limitedUsers: {
          isEnabled: () =>
            serverSettingsService.getSetting("limitedUsersEnabled") === true,
          hasUsers: () => limitedUsersService.hasUsers(),
          getSrpChallengeInputs: (username) =>
            limitedUsersService.getSrpChallengeInputs(username),
        },
        authorizeSubscription,
        activityEventForIdentity,
      }),
    );
    await new Promise<void>((resolve) => {
      server = serve(
        {
          fetch: app.fetch,
          websocket: { server: new WebSocketServer({ noServer: true }) },
          port: 0,
        },
        (info) => {
          port = info.port;
          resolve();
        },
      );
    });
    attachUnifiedUpgradeHandler(server, {
      frontendProxy: undefined,
      isApiPath: (urlPath) => urlPath.startsWith("/api"),
    });
  });

  afterEach(() => {
    for (const ws of sockets) ws.terminate();
    sockets.clear();
  });

  afterAll(async () => {
    remoteSessions?.shutdown();
    server?.close();
    await rm(testDir, { recursive: true, force: true });
  });

  /** The owner at their own browser, over the Local Access cookie. */
  const atBrowser = async (
    method: RelayHttpMethod,
    route: string,
    body?: unknown,
  ) =>
    (
      await fetch(`http://localhost:${port}${route}`, {
        method,
        headers: {
          Cookie: ownerCookie,
          "Content-Type": "application/json",
          "X-Yep-Anywhere": "true",
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    ).status;
  const configureOwner = (username: string, password: string) =>
    atBrowser("POST", "/api/remote-access/configure", {
      username,
      password,
      relayEnabled: false,
    });

  const connect = () =>
    new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${port}/api/ws`);
      sockets.add(ws);
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
    });
  const closeOf = (ws: WebSocket) =>
    new Promise<string>((resolve) =>
      ws.on("close", (code, reason) => resolve(`${code} ${reason}`)),
    );

  it("never promotes a deleted limited user's socket when the owner takes the name", async () => {
    expect(await configureOwner("owner", PASSWORD)).toBe(200);
    const guestAccount = { username: "guest", password: PASSWORD };
    expect(await atBrowser("POST", "/api/users", guestAccount)).toBe(201);
    const guest = await srpLogin(await connect(), "guest", PASSWORD);
    expect((await guest.request("GET", "/api/users")).status).toBe(403);

    expect(await atBrowser("DELETE", "/api/users/guest")).toBe(200);
    expect(await configureOwner("guest", "the-owners-own-password")).toBe(200);

    expect((await guest.request("GET", "/api/users")).status).toBe(401);
    expect((await guest.request("POST", "/api/auth/disable")).status).toBe(401);
    expect(authService.isEnabled()).toBe(true);

    // The owner is the superuser under the same name.
    const owner = await srpLogin(
      await connect(),
      "guest",
      "the-owners-own-password",
    );
    expect((await owner.request("GET", "/api/users")).status).toBe(200);
  });

  it("resumes a limited login as limited, even under the owner's name, and revokes it on delete", async () => {
    expect(await configureOwner("owner", PASSWORD)).toBe(200);
    const visitor = { username: "visitor", password: PASSWORD };
    expect(await atBrowser("POST", "/api/users", visitor)).toBe(201);
    const { login: visitorLogin } = await srpLogin(
      await connect(),
      "visitor",
      PASSWORD,
    );

    // Legacy overlap: owner now holds the same name as an existing limited user.
    await remoteAccess.configure(PASSWORD, { username: "visitor" });
    const { login: ownerLogin } = await srpLogin(
      await connect(),
      "visitor",
      PASSWORD,
    );
    const resumed = await srpResume(await connect(), visitorLogin);
    expect((await resumed.request("GET", "/api/users")).status).toBe(403);

    expect(await atBrowser("DELETE", "/api/users/visitor")).toBe(200);
    expect((await resumed.request("GET", "/api/users")).status).toBe(401);
    // The deleted limited user's saved resume credential is also revoked,
    // while the owner's saved resume credential under the same name still works.
    await expect(srpResume(await connect(), visitorLogin)).rejects.toThrow(
      /srp_invalid/,
    );
    const resumedOwner = await srpResume(await connect(), ownerLogin);
    expect((await resumedOwner.request("GET", "/api/users")).status).toBe(200);
  });

  it("refuses a legacy session without a principal when limited users exist or are enabled", async () => {
    expect(await configureOwner("owner", PASSWORD)).toBe(200);
    // Earlier tests already enabled limited users; verify refusal both while
    // enabled and while disabled with a limited user still on record.
    expect(
      await atBrowser("POST", "/api/users", {
        username: "legacy-guard",
        password: PASSWORD,
      }),
    ).toBe(201);
    const legacyKey = new Uint8Array(32).fill(7);
    const legacySessionId = await remoteSessions.createSession(
      "owner",
      legacyKey,
    );
    await expect(
      srpResume(await connect(), {
        identity: "owner",
        sessionId: legacySessionId,
        baseSessionKey: legacyKey,
      }),
    ).rejects.toThrow(/srp_invalid/);

    // Even after disabling limited users, the existing user record keeps
    // principal-less sessions refused.
    expect(
      await atBrowser("PUT", "/api/settings", { limitedUsersEnabled: false }),
    ).toBe(200);
    await expect(
      srpResume(await connect(), {
        identity: "owner",
        sessionId: legacySessionId,
        baseSessionKey: legacyKey,
      }),
    ).rejects.toThrow(/srp_invalid/);

    // Clean up and re-enable for subsequent tests.
    expect(await atBrowser("DELETE", "/api/users/legacy-guard")).toBe(200);
    expect(
      await atBrowser("PUT", "/api/settings", { limitedUsersEnabled: true }),
    ).toBe(200);
  });

  it("revokes colliding legacy principal-less sessions when deleting a limited user", async () => {
    expect(await configureOwner("owner", PASSWORD)).toBe(200);
    expect(
      await atBrowser("POST", "/api/users", {
        username: "overlap-legacy",
        password: PASSWORD,
      }),
    ).toBe(201);
    // Legacy overlap: owner takes the colliding name, while a pre-upgrade
    // principal-less session (e.g. from the limited user) exists under that name.
    await remoteAccess.configure(PASSWORD, { username: "overlap-legacy" });
    const { login: ownerLogin } = await srpLogin(
      await connect(),
      "overlap-legacy",
      PASSWORD,
    );
    const legacyKey = new Uint8Array(32).fill(9);
    const legacySessionId = await remoteSessions.createSession(
      "overlap-legacy",
      legacyKey,
    );

    // Deleting the colliding limited user must revoke the principal-less
    // session while preserving the owner's explicitly bound session.
    expect(await atBrowser("DELETE", "/api/users/overlap-legacy")).toBe(200);
    // Turning Limited Users completely off (zero users, disabled) must NOT
    // allow the deleted user's legacy session to resume as the owner.
    expect(
      await atBrowser("PUT", "/api/settings", { limitedUsersEnabled: false }),
    ).toBe(200);
    await expect(
      srpResume(await connect(), {
        identity: "overlap-legacy",
        sessionId: legacySessionId,
        baseSessionKey: legacyKey,
      }),
    ).rejects.toThrow(/srp_invalid/);

    // Explicit owner session still works.
    const resumedOwner = await srpResume(await connect(), ownerLogin);
    expect((await resumedOwner.request("GET", "/api/users")).status).toBe(200);

    // Restore Limited Users enabled for subsequent tests.
    expect(
      await atBrowser("PUT", "/api/settings", { limitedUsersEnabled: true }),
    ).toBe(200);
  });

  it("allows legacy PUT /relay rename with same password while closing old owner sockets", async () => {
    expect(
      await atBrowser("POST", "/api/remote-access/configure", {
        username: "old-owner",
        password: PASSWORD,
        relayEnabled: true,
        relayUrl: "wss://relay.example/ws",
      }),
    ).toBe(200);
    const oldSocket = await connect();
    await srpLogin(oldSocket, "old-owner", PASSWORD);
    const closed = closeOf(oldSocket);

    expect(
      await atBrowser("PUT", "/api/remote-access/relay", {
        url: "wss://relay.example/ws",
        username: "renamed-owner",
      }),
    ).toBe(200);
    expect(await closed).toBe("4001 Credentials changed");

    // Existing password works immediately under the new username.
    const renamed = await srpLogin(await connect(), "renamed-owner", PASSWORD);
    expect((await renamed.request("GET", "/api/users")).status).toBe(200);
  });

  it("serializes concurrent owner and limited-user reservation of the same name", async () => {
    expect(await configureOwner("initial-owner", PASSWORD)).toBe(200);
    const [ownerStatus, limitedStatus] = await Promise.all([
      configureOwner("contested", PASSWORD),
      atBrowser("POST", "/api/users", {
        username: "contested",
        password: PASSWORD,
      }),
    ]);
    expect([ownerStatus, limitedStatus].sort()).toEqual([200, 400]);
  });

  it("closes every other owner socket when the password changes", async () => {
    expect(await configureOwner("owner", PASSWORD)).toBe(200);
    const [callerSocket, otherSocket] = [await connect(), await connect()];
    const caller = await srpLogin(callerSocket, "owner", PASSWORD);
    const other = await srpLogin(otherSocket, "owner", PASSWORD);
    expect((await other.request("GET", "/api/users")).status).toBe(200);

    const closed = Promise.all([callerSocket, otherSocket].map(closeOf));
    // Rejects if the socket closes first.
    const changed = await caller.request(
      "POST",
      "/api/remote-access/configure?confirmConnectionImpact=1",
      { password: "a-replacement-password" },
    );
    expect(changed.status).toBe(200);
    expect(await closed).toEqual(Array(2).fill("4001 Credentials changed"));
    await expect(srpResume(await connect(), other.login)).rejects.toThrow(
      /srp_invalid/,
    );
  });

  it("refuses a stale owner socket nobody has closed yet", async () => {
    expect(await configureOwner("owner", PASSWORD)).toBe(200);
    const socket = await connect();
    const owner = await srpLogin(socket, "owner", PASSWORD);
    await remoteAccess.configure("a-replacement-password");
    await expect(owner.request("GET", "/api/users")).rejects.toThrow(
      "Closed before response: 4001",
    );
  });

  it("reserves the owner's name from new limited users while the account exists", async () => {
    expect(await configureOwner("reserved", PASSWORD)).toBe(200);
    for (const username of ["reserved", "Reserved"])
      expect(
        await atBrowser("POST", "/api/users", { username, password: PASSWORD }),
      ).toBe(400);
    expect(await atBrowser("DELETE", "/api/remote-access/relay")).toBe(200);
    expect(
      await atBrowser("POST", "/api/users", {
        username: "reserved",
        password: PASSWORD,
      }),
    ).toBe(201);
  });

  it("keeps a live owner login when Remote Access is only disabled", async () => {
    expect(await configureOwner("owner", PASSWORD)).toBe(200);
    const owner = await srpLogin(await connect(), "owner", PASSWORD);
    expect(await atBrowser("POST", "/api/remote-access/disable")).toBe(200);
    expect((await owner.request("GET", "/api/users")).status).toBe(200);
  });
});
