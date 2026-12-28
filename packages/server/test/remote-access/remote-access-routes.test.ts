import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTHENTICATED_SRP_TRANSPORT } from "../../src/middleware/authenticated-transport.js";
import { RemoteAccessService } from "../../src/remote-access/RemoteAccessService.js";
import { RemoteSessionService } from "../../src/remote-access/RemoteSessionService.js";
import { createRemoteAccessRoutes } from "../../src/remote-access/routes.js";
import { configureAuthAudit } from "../../src/security/authAuditLog.js";

const RELAY = "wss://relay.example/ws";
const PASSWORD = "long-enough";

describe("Remote Access routes", () => {
  let dataDir: string;
  let service: RemoteAccessService;
  let sessions: RemoteSessionService;
  let routes: Hono;
  /** Logins left when the relay connection was told of each change. */
  let loginsAtRelayChange: number[];
  let relaySyncOptions: Array<{ stopOnly?: boolean } | undefined>;
  let limitedUsers: string[];

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "remote-routes-"));
    configureAuthAudit(dataDir);
    service = new RemoteAccessService({ dataDir });
    await service.initialize();
    sessions = new RemoteSessionService({ dataDir });
    await sessions.initialize();
    loginsAtRelayChange = [];
    relaySyncOptions = [];
    limitedUsers = [];
    routes = createRemoteAccessRoutes({
      remoteAccessService: service,
      remoteSessionService: sessions,
      hasLimitedUser: (username) => limitedUsers.includes(username),
      onRelayConfigChanged: async (syncOptions) => {
        loginsAtRelayChange.push(sessions.listSessions().length);
        relaySyncOptions.push(syncOptions);
      },
    });
  });

  afterEach(async () => {
    configureAuthAudit(undefined);
    sessions.shutdown();
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  const send = async (
    method: string,
    route: string,
    body?: unknown,
    env?: object,
  ) => {
    const response = await routes.request(
      route,
      {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      },
      env,
    );
    return { status: response.status, body: await response.json() };
  };
  const srpCaller = (transport: "direct" | "relay", username = "alice") => ({
    [AUTHENTICATED_SRP_TRANSPORT]: {
      kind: "srp",
      username,
      principal: {
        kind: "owner",
        credentialSalt: service.getCredentials()?.salt,
      },
      sessionId: "session-1",
      transportNonce: "nonce",
      authenticationMethod: "srp-full",
      transport,
      connectionId: "connection-1",
      closeConnection: () => {},
      closeAfterResponse: () => {},
      deferAfterResponse: () => {},
    },
  });
  const configureDirectOnly = () =>
    send("POST", "/configure", {
      username: "alice",
      password: PASSWORD,
      relayEnabled: false,
    });
  const configureRelay = () =>
    send("POST", "/configure", {
      username: "alice",
      password: PASSWORD,
      relayEnabled: true,
      relayUrl: RELAY,
    });

  it("sets up Direct-only and relay accounts in one request", async () => {
    expect(await configureDirectOnly()).toEqual({
      status: 200,
      body: { success: true, username: "alice" },
    });
    expect((await send("GET", "/config")).body).toEqual({
      enabled: true,
      configured: true,
      username: "alice",
      relayEnabled: false,
      savedRelayUrl: null,
    });

    expect((await configureRelay()).status).toBe(200);
    expect((await send("GET", "/relay")).body).toEqual({
      relay: { url: RELAY, username: "alice" },
      enabled: true,
      savedRelayUrl: RELAY,
    });

    expect((await send("PUT", "/relay", { enabled: false })).status).toBe(200);
    expect((await send("GET", "/relay")).body).toEqual({
      relay: null,
      enabled: false,
      savedRelayUrl: RELAY,
    });
  });

  it("keeps an older client's two-step setup and password change working", async () => {
    const relay = { url: RELAY, username: "alice" };
    expect((await send("PUT", "/relay", relay)).status).toBe(200);
    const change = () => send("POST", "/configure", { password: PASSWORD });
    expect((await change()).status).toBe(200);
    expect(service.getActiveRelayConfig()).toEqual(relay);

    await service.setRelayEnabled(false);
    expect((await change()).status).toBe(200);
    expect(service.isRelayEnabled()).toBe(false);
  });

  it("does not let an older client turn the relay back on unknowingly", async () => {
    await configureDirectOnly();
    const relay = { url: RELAY, username: "alice" };
    const refused = await send("PUT", "/relay", relay);
    expect(refused).toMatchObject({
      status: 409,
      body: { reason: "direct-only" },
    });
    expect(service.getRelayConfig()).toBeNull();
    expect(
      (await send("PUT", "/relay", { ...relay, enabled: true })).status,
    ).toBe(200);
    expect(service.getRelayConfig()).toEqual(relay);
  });

  it("judges an overlapping change by the configuration it will apply to", async () => {
    await configureRelay();
    // Sent while the relay is on, applied after it was turned off.
    const [off, stale] = await Promise.all([
      configureDirectOnly(),
      send("PUT", "/relay", { url: RELAY, username: "alice" }),
    ]);
    expect([off.status, stale.status]).toEqual([200, 409]);
    expect(service.isRelayEnabled()).toBe(false);
  });

  it("never gives the owner a limited user's name", async () => {
    limitedUsers = ["guest"];
    const taken = {
      status: 400,
      body: { error: "Username is already used by a limited user" },
    };
    expect(
      await send("PUT", "/relay", { url: RELAY, username: "guest" }),
    ).toEqual(taken);
    expect(
      await send("POST", "/configure", {
        username: "guest",
        password: PASSWORD,
        relayEnabled: false,
      }),
    ).toEqual(taken);
    expect(service.getUsername()).toBeNull();

    // A limited user an older server let take the owner's name cannot block
    // the owner's next password.
    await configureDirectOnly();
    limitedUsers = ["alice"];
    expect(
      (await send("POST", "/configure", { password: PASSWORD })).status,
    ).toBe(200);
  });

  it("supports both legacy PUT /relay renames and atomic POST /configure renames", async () => {
    await configureRelay();
    await sessions.createSession("alice", new Uint8Array(32));
    // Left by whoever used the new name before.
    await sessions.createSession("bob", new Uint8Array(32));

    // A Direct SRP caller renaming via PUT /relay is warned before its own login ends.
    expect(
      await send(
        "PUT",
        "/relay",
        { url: RELAY, username: "bob" },
        srpCaller("direct"),
      ),
    ).toMatchObject({
      status: 409,
      body: {
        connectionImpact: { reasons: [{ kind: "remote-session-ended" }] },
      },
    });

    loginsAtRelayChange = [];
    expect(
      (await send("PUT", "/relay", { url: RELAY, username: "bob" })).status,
    ).toBe(200);
    expect(service.getRelayConfig()).toEqual({ url: RELAY, username: "bob" });
    expect(service.isEnabled()).toBe(true);
    // Both ended, and before the relay could carry a new connection.
    expect(loginsAtRelayChange).toEqual([0]);

    // Older clients that follow with POST /configure { password } also succeed.
    expect(
      (await send("POST", "/configure", { password: PASSWORD })).status,
    ).toBe(200);
    expect(service.getRelayConfig()).toEqual({ url: RELAY, username: "bob" });

    // Newer clients can rename and rotate password atomically in one call.
    await sessions.createSession("bob", new Uint8Array(32));
    await sessions.createSession("carol", new Uint8Array(32));
    loginsAtRelayChange = [];
    expect(
      (
        await send("POST", "/configure", {
          username: "carol",
          password: PASSWORD,
        })
      ).status,
    ).toBe(200);
    expect(service.getRelayConfig()).toEqual({ url: RELAY, username: "carol" });
    expect(loginsAtRelayChange).toEqual([0]);
  });

  it("rejects malformed fields without changing anything", async () => {
    await configureRelay();
    const before = service.getConfig();
    const relay = { url: RELAY, username: "alice" };
    const account = { username: "alice", password: PASSWORD };
    for (const [method, route, body] of [
      ["PUT", "/relay", { enabled: "false" }],
      ["PUT", "/relay", { ...relay, enabled: 1 }],
      ["PUT", "/relay", { ...relay, enabled: false }],
      ["PUT", "/relay", { url: 5, username: "alice" }],
      ["PUT", "/relay", { enabled: true }],
      ["PUT", "/relay", []],
      ["POST", "/configure", { ...account, relayEnabled: "false" }],
      ["POST", "/configure", { ...account, relayUrl: "wss://other/ws" }],
      ["POST", "/configure", { ...account, username: "Alice" }],
      ["POST", "/configure", { password: 12345678 }],
      ["POST", "/configure", null],
    ] as const) {
      expect({
        body,
        status: (await send(method, route, body)).status,
      }).toEqual({ body, status: 400 });
    }
    expect(service.getConfig()).toEqual(before);
  });

  it("asks only the callers that leaving the relay cuts off", async () => {
    await configureRelay();
    const login = await sessions.createSession("alice", new Uint8Array(32));
    const off = { enabled: false };
    expect(await send("PUT", "/relay", off, srpCaller("relay"))).toMatchObject({
      status: 409,
      body: { connectionImpact: { reasons: [{ kind: "relay-disconnected" }] } },
    });
    expect(service.isRelayEnabled()).toBe(true);

    expect((await send("PUT", "/relay", off, srpCaller("direct"))).status).toBe(
      200,
    );
    expect(sessions.getSession(login)).not.toBeNull();
  });

  it("sees through how a relay URL is typed", async () => {
    await configureRelay();
    expect(
      (
        await send(
          "PUT",
          "/relay",
          { url: "https://relay.example/", username: "alice" },
          srpCaller("relay"),
        )
      ).status,
    ).toBe(200);
  });

  it("removes the password with the relay", async () => {
    await configureRelay();
    expect((await send("DELETE", "/relay")).status).toBe(200);
    expect((await send("GET", "/config")).body).toMatchObject({
      configured: false,
      username: null,
    });
    expect((await send("POST", "/enable")).status).toBe(400);
  });

  it.each([
    [
      "Direct-only",
      () =>
        send("POST", "/configure", { password: PASSWORD, relayEnabled: false }),
    ],
    ["a cleared password", () => send("POST", "/clear")],
    ["a removed account", () => send("DELETE", "/relay")],
  ])(
    "stops the relay for %s even when logins cannot be ended",
    async (_label, leave) => {
      await configureRelay();
      loginsAtRelayChange = [];
      vi.spyOn(sessions, "invalidateUserSessions").mockRejectedValue(
        new Error("disk full"),
      );
      expect(await leave()).toEqual({
        status: 400,
        body: { error: "disk full" },
      });
      expect(service.getActiveRelayConfig()).toBeNull();
      expect(loginsAtRelayChange).toHaveLength(1);
    },
  );

  it("never starts a relay before the logins it could carry have ended", async () => {
    await configureDirectOnly();
    loginsAtRelayChange = [];
    relaySyncOptions = [];
    vi.spyOn(sessions, "invalidateUserSessions").mockRejectedValue(
      new Error("disk full"),
    );
    expect((await configureRelay()).status).toBe(400);
    expect(loginsAtRelayChange).toEqual([]);
  });

  it("stops an obsolete relay without starting its replacement when logins cannot be ended", async () => {
    await configureRelay();
    loginsAtRelayChange = [];
    relaySyncOptions = [];
    vi.spyOn(sessions, "invalidateUserSessions").mockRejectedValue(
      new Error("disk full"),
    );
    expect(
      (
        await send("POST", "/configure", {
          username: "bob",
          password: PASSWORD,
          relayEnabled: true,
          relayUrl: "wss://other-relay.example/ws",
        })
      ).status,
    ).toBe(400);
    expect(relaySyncOptions).toEqual([{ stopOnly: true }]);
  });

  it("audits how the caller really reached the server", async () => {
    await configureRelay();
    await send("PUT", "/relay", { enabled: false }, srpCaller("direct"));
    const log = await fs.readFile(
      path.join(dataDir, "logs", "auth-events.jsonl"),
      "utf8",
    );
    expect(JSON.parse(log.trim().split("\n").at(-1)!)).toMatchObject({
      event: "remote-access-relay",
      transport: "direct",
      details: { change: "disable" },
    });
  });
});
