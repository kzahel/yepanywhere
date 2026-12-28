import { once } from "node:events";
import * as fs from "node:fs/promises";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import { LimitedUsersService } from "../src/auth/LimitedUsersService.js";
import { takeRemoteAccessSetup } from "../src/cli-remote-access-options.js";
import { setupRemoteAccess } from "../src/cli-setup.js";
import { RemoteAccessService } from "../src/remote-access/RemoteAccessService.js";
import { RemoteSessionService } from "../src/remote-access/RemoteSessionService.js";
import { configureAuthAudit } from "../src/security/authAuditLog.js";

const PASSWORD = "long-enough";

describe("--setup-remote-access", () => {
  let dataDir: string;
  let relay: WebSocketServer;
  let relayUrl: string;
  let relayReply: object;
  let relayCalls: number;

  beforeEach(async () => {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "cli-setup-"));
    vi.stubEnv("YEP_DATA_DIR", dataDir);
    vi.spyOn(console, "log").mockImplementation(() => {});
    relayReply = { type: "server_registered" };
    relayCalls = 0;
    relay = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    relay.on("connection", (ws) => {
      relayCalls++;
      ws.on("message", () => ws.send(JSON.stringify(relayReply)));
    });
    await once(relay, "listening");
    relayUrl = `ws://127.0.0.1:${(relay.address() as AddressInfo).port}/ws`;
  });

  afterEach(async () => {
    configureAuthAudit(undefined);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await new Promise((resolve) => relay.close(resolve));
    await fs.rm(dataDir, { recursive: true, force: true });
  });

  /** What a server started afterwards would use. */
  const saved = async () => {
    const service = new RemoteAccessService({ dataDir });
    await service.initialize();
    return service;
  };

  it("sets up a relay, then Direct-only without contacting it", async () => {
    await setupRemoteAccess({
      username: "alice",
      password: PASSWORD,
      relayUrl,
    });
    expect((await saved()).getActiveRelayConfig()).toEqual({
      url: relayUrl,
      username: "alice",
    });
    expect(relayCalls).toBe(1);

    await setupRemoteAccess({
      username: "alice",
      password: PASSWORD,
      noRelay: true,
    });
    expect((await saved()).getConfig()).toEqual({
      enabled: true,
      configured: true,
      username: "alice",
      relayEnabled: false,
      savedRelayUrl: relayUrl,
    });
    expect(relayCalls).toBe(1);

    const audit = (
      await fs.readFile(path.join(dataDir, "logs", "auth-events.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line).details);
    expect(audit).toEqual([
      { mode: "relay", via: "cli" },
      { mode: "direct-only", via: "cli" },
    ]);
  });

  it("leaves a working setup alone when the relay refuses the new one", async () => {
    await setupRemoteAccess({
      username: "alice",
      password: PASSWORD,
      noRelay: true,
    });
    const file = path.join(dataDir, "remote-access.json");
    const before = await fs.readFile(file, "utf8");
    relayReply = { type: "server_rejected", reason: "username_taken" };
    await expect(
      setupRemoteAccess({ username: "bob", password: PASSWORD, relayUrl }),
    ).rejects.toThrow(/already registered/);
    expect(await fs.readFile(file, "utf8")).toBe(before);
  });

  it("ends the owner's saved logins under the old and new names", async () => {
    await setupRemoteAccess({
      username: "alice",
      password: PASSWORD,
      noRelay: true,
    });
    const openSessions = async () => {
      const sessions = new RemoteSessionService({
        dataDir,
        persistSessionsToDisk: true,
      });
      await sessions.initialize();
      return sessions;
    };
    const server = await openSessions();
    for (const name of ["alice", "bob", "guest"])
      await server.createSession(name, new Uint8Array(32));
    server.shutdown();

    await setupRemoteAccess({
      username: "bob",
      password: PASSWORD,
      noRelay: true,
    });
    const restarted = await openSessions();
    expect(restarted.listSessions().map((s) => s.username)).toEqual(["guest"]);
    restarted.shutdown();
  });

  it("refuses a limited user's name before contacting the relay", async () => {
    const users = new LimitedUsersService({ dataDir });
    await users.initialize();
    await users.create({ username: "guest", password: PASSWORD });
    await expect(
      setupRemoteAccess({ username: "guest", password: PASSWORD, relayUrl }),
    ).rejects.toThrow(/limited user/);
    expect(relayCalls).toBe(0);
    expect((await saved()).isConfigured()).toBe(false);
  });
});

describe("takeRemoteAccessSetup", () => {
  const alice = {
    username: "alice",
    password: PASSWORD,
    noRelay: false,
    relayUrl: undefined,
  };
  const orders = (...parts: string[][]) =>
    parts.flatMap((first) => {
      const rest = parts.filter((part) => part !== first);
      return [[first, ...rest].flat(), [first, ...rest.toReversed()].flat()];
    });

  type Setup = typeof alice | { relayUrl: string };
  it.each<[string[], Setup]>([
    ...orders(
      ["--no-relay"],
      ["--setup-remote-access"],
      ["--username", "alice"],
    ).map((argv): [string[], Setup] => [argv, { ...alice, noRelay: true }]),
    ...orders(
      ["--relay", "wss://r/ws"],
      ["--setup-remote-access"],
      ["--username", "alice"],
    ).map((argv): [string[], Setup] => [
      argv,
      { ...alice, relayUrl: "wss://r/ws" },
    ]),
    [["--setup-remote-access", "--username", "alice"], alice],
  ])("%j", (argv, setup) => {
    const args = [...argv];
    expect(takeRemoteAccessSetup(args, PASSWORD)).toEqual({ setup });
    expect(args).toEqual([]);
  });

  it.each([
    [["--relay", "wss://r/ws", "--no-relay"], PASSWORD, /not both/],
    [["--relay"], PASSWORD, /requires a URL/],
    [["--username"], PASSWORD, /--username requires a value/],
    [[], PASSWORD, /requires --username/],
    [["--username", "alice"], undefined, /requires --password/],
  ])("refuses %j with password %s", (options, password, error) => {
    expect(
      takeRemoteAccessSetup(["--setup-remote-access", ...options], password),
    ).toEqual({ error: expect.stringMatching(error) });
  });

  it("claims its options only with the command", () => {
    expect(takeRemoteAccessSetup(["--no-relay"], undefined)).toEqual({
      error: expect.stringMatching(/only used with/),
    });
    expect(takeRemoteAccessSetup([], PASSWORD)).toEqual({
      error: expect.stringMatching(/only used with/),
    });
    // Left for the caller to report as unknown.
    const args = ["--relay", "wss://r/ws"];
    expect(takeRemoteAccessSetup(args, undefined)).toEqual({});
    expect(args).toHaveLength(2);
  });
});
