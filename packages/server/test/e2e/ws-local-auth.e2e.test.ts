import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { upgradeWebSocket } from "@hono/node-server";
import { WebSocketServer } from "ws";
import type {
  RelayRequest,
  RelayResponse,
  YepMessage,
} from "@yep-anywhere/shared";
import { decodeJsonFrame, encodeJsonFrame } from "@yep-anywhere/shared";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import WebSocket from "ws";
import { createApp } from "../setup/create-app.js";
import { AuthService } from "../../src/auth/AuthService.js";
import { SESSION_COOKIE_NAME } from "../../src/auth/routes.js";
import { attachUnifiedUpgradeHandler } from "../../src/frontend/index.js";
import { wireBytes } from "../../src/peer-api/srp-protocol.js";
import {
  RemoteAccessService,
  RemoteSessionService,
} from "../../src/remote-access/index.js";
import { createWsRelayRoutes } from "../../src/routes/ws-relay.js";
import { srpLogin, srpResume } from "../support/srp-client.js";
import { ScriptedClaudeProvider } from "../support/scripted-provider.js";
import { UploadManager } from "../../src/uploads/manager.js";
import { EventBus } from "../../src/watcher/index.js";

const REMOTE_USERNAME = "local-auth-user";
const REMOTE_PASSWORD = "local-auth-remote-password";

describe("WebSocket Local Cookie Auth E2E", () => {
  let testDir: string;
  let server: ReturnType<typeof serve>;
  let serverPort: number;
  let cookieHeader: string;
  let mockSdk: ScriptedClaudeProvider;
  let eventBus: EventBus;
  let remoteAccessService: RemoteAccessService;
  let remoteSessionService: RemoteSessionService;
  const openSockets = new Set<WebSocket>();

  beforeAll(async () => {
    testDir = join(tmpdir(), `ws-local-auth-test-${randomUUID()}`);
    const projectPath = "/home/user/testproject";
    const encodedPath = projectPath.replaceAll("/", "-");

    await mkdir(join(testDir, "localhost", encodedPath), { recursive: true });
    await writeFile(
      join(testDir, "localhost", encodedPath, "test-session.jsonl"),
      `{"type":"user","cwd":"${projectPath}","message":{"content":"Hello"}}\n`,
    );

    const dataDir = join(testDir, "data");
    await mkdir(dataDir, { recursive: true });

    mockSdk = new ScriptedClaudeProvider();
    eventBus = new EventBus();

    const authService = new AuthService({
      dataDir,
      cookieSecret: "ws-local-auth-cookie-secret",
    });
    await authService.initialize();
    await authService.enableAuth("local-auth-password");
    const sessionId = await authService.createSession("ws-local-auth-test");
    cookieHeader = `${SESSION_COOKIE_NAME}=${sessionId}`;

    remoteAccessService = new RemoteAccessService({ dataDir });
    await remoteAccessService.initialize();
    remoteSessionService = new RemoteSessionService({ dataDir });
    await remoteSessionService.initialize();

    const { app, supervisor } = createApp({
      provider: mockSdk,
      projectsDir: testDir,
      eventBus,
      authService,
      authDisabled: false,
      remoteAccessService,
      remoteSessionService,
    });

    const wss = new WebSocketServer({ noServer: true });
    const baseUrl = "http://localhost:0";
    const uploadManager = new UploadManager({
      uploadsDir: join(testDir, "uploads"),
    });
    const wsRelayHandler = createWsRelayRoutes({
      upgradeWebSocket,
      app,
      baseUrl,
      supervisor,
      eventBus,
      uploadManager,
      remoteAccessService,
      remoteSessionService,
    });
    app.get("/api/ws", wsRelayHandler);

    server = serve(
      { fetch: app.fetch, websocket: { server: wss }, port: 0 },
      (info) => {
        serverPort = info.port;
      },
    );
    attachUnifiedUpgradeHandler(server, {
      frontendProxy: undefined,
      isApiPath: (urlPath) => urlPath.startsWith("/api"),
    });

    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  });

  // Direct-only: the same admission applies whether or not a relay is used.
  beforeEach(() =>
    remoteAccessService.configure(REMOTE_PASSWORD, {
      username: REMOTE_USERNAME,
      relayEnabled: false,
    }),
  );

  afterEach(() => {
    for (const ws of openSockets) ws.terminate();
    openSockets.clear();
  });

  afterAll(async () => {
    remoteSessionService?.shutdown();
    server?.close();
    await rm(testDir, { recursive: true, force: true });
  });

  function connectWebSocket(cookie?: string): Promise<WebSocket> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://localhost:${serverPort}/api/ws`, {
        headers: cookie ? { Cookie: cookie } : undefined,
      });
      openSockets.add(ws);
      ws.on("open", () => resolve(ws));
      ws.on("error", reject);
      setTimeout(() => reject(new Error("WebSocket connection timeout")), 5000);
    });
  }

  function closeCode(ws: WebSocket): Promise<number> {
    return new Promise((resolve) => ws.on("close", (code) => resolve(code)));
  }

  it("rejects a cookieless upgrade while Remote Access is off", async () => {
    await remoteAccessService.disable();
    await expect(connectWebSocket()).rejects.toThrow(
      "Unexpected server response: 401",
    );
    await expect(
      connectWebSocket(`${SESSION_COOKIE_NAME}=expired`),
    ).rejects.toThrow("Unexpected server response: 401");
  });

  it("refuses application requests on a cookieless upgrade before an SRP login", async () => {
    // Loopback is trusted without SRP only when no password protects it.
    for (const cookie of [undefined, `${SESSION_COOKIE_NAME}=expired`]) {
      const ws = await connectWebSocket(cookie);
      const closed = closeCode(ws);
      const answers: unknown[] = [];
      ws.on("message", (data) => answers.push(data.toString()));
      const request: RelayRequest = {
        type: "request",
        id: randomUUID(),
        method: "GET",
        path: "/health",
      };
      ws.send(encodeJsonFrame(request));
      expect(await closed).toBe(4001);
      expect(answers).toEqual([]);
    }
  });

  it("keeps every other cookieless request refused", async () => {
    const statuses = await Promise.all(
      ["/api/ws", "/api/settings", "/api/remote-access/config"].map(
        async (route) =>
          (await fetch(`http://localhost:${serverPort}${route}`)).status,
      ),
    );
    expect(statuses).toEqual([401, 401, 401]);
  });

  it("gives an SRP login over a cookieless upgrade the owner's access", async () => {
    const tunnel = await srpLogin(
      await connectWebSocket(),
      REMOTE_USERNAME,
      REMOTE_PASSWORD,
    );
    const config = await tunnel.request("GET", "/api/remote-access/config");
    expect(config).toMatchObject({
      status: 200,
      body: { enabled: true, configured: true, relayEnabled: false },
    });
  });

  describe("resuming a saved SRP login", () => {
    const login = async () =>
      (
        await srpLogin(
          await connectWebSocket(),
          REMOTE_USERNAME,
          REMOTE_PASSWORD,
        )
      ).login;

    it("is refused while Remote Access is disabled, even mid-handshake", async () => {
      const saved = await login();
      // The cookie admits the socket whether or not SRP logins are accepted.
      await remoteAccessService.disable();
      await expect(
        srpResume(await connectWebSocket(cookieHeader), saved),
      ).rejects.toThrow(/srp_invalid/);

      await remoteAccessService.enable();
      await expect(
        srpResume(await connectWebSocket(), saved, () =>
          remoteAccessService.disable(),
        ),
      ).rejects.toThrow(/srp_invalid/);

      // The refusals above were Remote Access's state, not the saved login.
      await remoteAccessService.enable();
      const resumed = await srpResume(await connectWebSocket(), saved);
      expect((await resumed.request("GET", "/health")).status).toBe(200);
    });

    it("judges a login by its password and upgrades legacy owner sessions seamlessly", async () => {
      const saved = await login();
      const session = remoteSessionService.getSession(saved.sessionId)!;
      // The clock stepped back between setting the password and logging in.
      session.createdAt = new Date(Date.now() - 60_000).toISOString();
      const resume = async () => srpResume(await connectWebSocket(), saved);
      await expect(resume()).resolves.toBeDefined();

      // A pre-upgrade session without a recorded principal created before the
      // current password is refused.
      session.principal = undefined;
      session.createdAt = new Date(Date.now() - 60_000).toISOString();
      await expect(resume()).rejects.toThrow(/srp_invalid/);

      // On a single-owner install (no limited users), a pre-upgrade owner
      // session created after the current password resumes seamlessly and
      // records its owner principal.
      session.createdAt = new Date(Date.now() + 1_000).toISOString();
      const upgraded = await resume();
      expect((await upgraded.request("GET", "/health")).status).toBe(200);
      expect(
        remoteSessionService.getSession(saved.sessionId)?.principal,
      ).toEqual({
        kind: "owner",
        credentialSalt: remoteAccessService.getCredentials()!.salt,
      });
    });

    it("is refused once the password is replaced behind the session store", async () => {
      const saved = await login();
      await remoteAccessService.configure("a-newer-remote-password");
      expect(remoteSessionService.getSession(saved.sessionId)).not.toBeNull();
      await expect(srpResume(await connectWebSocket(), saved)).rejects.toThrow(
        /srp_invalid/,
      );
    });
  });

  it("allows cookie-authenticated localhost websocket without SRP handshake", async () => {
    const ws = await connectWebSocket(cookieHeader);
    const request: RelayRequest = {
      type: "request",
      id: randomUUID(),
      method: "GET",
      path: "/health",
    };

    const response = await new Promise<RelayResponse>((resolve, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Timed out waiting for WS response")),
        5000,
      );

      ws.on("message", (data, isBinary) => {
        try {
          const bytes = wireBytes(data);
          const msg = isBinary
            ? decodeJsonFrame<YepMessage>(bytes)
            : (JSON.parse(bytes.toString("utf8")) as YepMessage);
          if (msg.type === "response" && msg.id === request.id) {
            clearTimeout(timeout);
            resolve(msg);
          }
        } catch {
          // Ignore unrelated frames
        }
      });

      ws.send(encodeJsonFrame(request));
    });

    expect(response.status).toBe(200);
    ws.close();
  });
});
