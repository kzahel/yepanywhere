import { once } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { HttpBindings } from "@hono/node-server";
import { SPEECH_RELAY_CHANNEL } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { createRelayServer } from "../../../relay/src/server.js";
import { RemoteAccessService } from "../../src/remote-access/RemoteAccessService.js";
import { RemoteSessionService } from "../../src/remote-access/RemoteSessionService.js";
import { createRemoteAccessRoutes } from "../../src/remote-access/routes.js";
import { RelayConnectionRegistry } from "../../src/routes/relay-connection-registry.js";
import {
  type AcceptRelayConnectionDeps,
  createAcceptRelayConnection,
} from "../../src/routes/ws-relay.js";
import { getServerCompatibilityInfo } from "../../src/routes/version.js";
import {
  type SyncRelayConnection,
  createRelayConnectionSync,
} from "../../src/server-relay-connection.js";
import { RelayClientService } from "../../src/services/RelayClientService.js";
import { srpLogin, srpResume } from "../support/srp-client.js";

const USERNAME = "relay-owner";
const PASSWORD = "relay-owner-password";
const CONFIRMED = "/api/remote-access/relay?confirmConnectionImpact=1";

describe("leaving relay mode, over a real relay", () => {
  let dataDir: string;
  let relay: Awaited<ReturnType<typeof createRelayServer>>;
  let relayUrl: string;
  let service: RemoteAccessService;
  let sessions: RemoteSessionService;
  let appRelay: RelayClientService;
  let speechRelay: RelayClientService;
  let sync: SyncRelayConnection;
  /** Runs when a handed-over socket reaches the server, before it is judged. */
  let beforeHandoff: (() => Promise<unknown>) | undefined;
  /** Runs while a start waits for what it will register. */
  let beforeStart: (() => Promise<unknown>) | undefined;
  let onRelayChange: SyncRelayConnection;
  /** How the server closed the sockets handed to it. */
  let closeReasons: string[];
  const phones = new Set<WebSocket>();

  beforeEach(async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "relay-sync-"));
    relay = await createRelayServer({
      inMemoryDb: true,
      disableTelemetry: true,
      logLevel: "silent",
      disablePrettyPrint: true,
    });
    relayUrl = `ws://127.0.0.1:${relay.port}/ws`;
    service = new RemoteAccessService({ dataDir });
    await service.initialize();
    sessions = new RemoteSessionService({ dataDir });
    await sessions.initialize();
    appRelay = new RelayClientService();
    speechRelay = new RelayClientService();
    beforeHandoff = undefined;
    beforeStart = undefined;

    onRelayChange = () => sync();
    closeReasons = [];

    const app = new Hono<{ Bindings: HttpBindings }>();
    const relayConnections = new RelayConnectionRegistry();
    const accept = createAcceptRelayConnection({
      app,
      baseUrl: "http://localhost:0",
      remoteAccessService: service,
      remoteSessionService: sessions,
      relayConnections,
    } as AcceptRelayConnectionDeps);
    sync = createRelayConnectionSync({
      remoteAccessService: service,
      relayClientService: appRelay,
      relaySpeechClientService: speechRelay,
      relayConnections,
      installService: { getInstallId: () => "relay-sync-install" },
      nativePushService: { version: () => undefined } as never,
      serverSettingsService: { getSetting: () => false } as never,
      speechBackendRegistry: { enabledIds: () => ["any"] } as never,
      deviceBridgeService: undefined,
      getCompatibility: async (options) => {
        await beforeStart?.();
        return getServerCompatibilityInfo(options);
      },
      getAcceptRelayConnection: () => async (ws, message, isBinary) => {
        await beforeHandoff?.();
        const close = ws.close.bind(ws);
        ws.close = (code, reason) => {
          closeReasons.push(`${code} ${reason}`);
          close(code, reason);
        };
        accept(ws, message, isBinary);
      },
    });
    app.route(
      "/api/remote-access",
      createRemoteAccessRoutes({
        remoteAccessService: service,
        remoteSessionService: sessions,
        onRelayConfigChanged: () => onRelayChange(),
      }),
    );

    await service.configure(PASSWORD, {
      username: USERNAME,
      relayEnabled: true,
      relayUrl,
    });
    await sync();
    await waitForRelay();
  });

  afterEach(async () => {
    for (const phone of phones) phone.terminate();
    phones.clear();
    appRelay.stop();
    speechRelay.stop();
    sessions.shutdown();
    await relay.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const waitForRelay = () =>
    vi.waitFor(() => {
      expect(appRelay.getState().status).toBe("waiting");
      expect(speechRelay.getState().status).toBe("waiting");
    });

  /** Reach the server through the relay, as a phone does. */
  async function dial(channel?: typeof SPEECH_RELAY_CHANNEL) {
    const phone = new WebSocket(relayUrl);
    phones.add(phone);
    await once(phone, "open");
    phone.send(
      JSON.stringify(
        channel
          ? { type: "client_connect_channel", username: USERNAME, channel }
          : { type: "client_connect", username: USERNAME },
      ),
    );
    const [reply] = await once(phone, "message");
    expect(JSON.parse(String(reply))).toEqual({ type: "client_connected" });
    return phone;
  }
  // The relay does not pass on the server's close code.
  const closeOf = async (phone: WebSocket) => {
    const [, reason] = await once(phone, "close");
    return String(reason);
  };

  it("answers the caller before its socket closes, and ends every other", async () => {
    const callerSocket = await dial();
    const caller = await srpLogin(callerSocket, USERNAME, PASSWORD);
    await waitForRelay();
    const otherSocket = await dial();
    const other = await srpLogin(otherSocket, USERNAME, PASSWORD);
    const speechSocket = await dial(SPEECH_RELAY_CHANNEL);
    await srpResume(speechSocket, other.login);

    const off = { enabled: false };
    expect(
      await caller.request("PUT", "/api/remote-access/relay", off),
    ).toMatchObject({ status: 409 });
    expect(otherSocket.readyState).toBe(WebSocket.OPEN);

    const closed = Promise.all(
      [callerSocket, otherSocket, speechSocket].map(closeOf),
    );
    // Rejects if the socket closes first.
    expect(await caller.request("PUT", CONFIRMED, off)).toMatchObject({
      status: 200,
      body: { success: true },
    });
    expect(await closed).toEqual(Array(3).fill("Peer disconnected"));
    expect(appRelay.getState().status).toBe("disconnected");
    expect(speechRelay.getState().status).toBe("disconnected");
    // The account and its logins carry on over direct connections.
    expect(service.isEnabled()).toBe(true);
    expect(sessions.listSessions().length).toBeGreaterThan(0);
  });

  it("leaves the caller's socket to its response when another sync overlaps", async () => {
    const phone = await dial();
    const caller = await srpLogin(phone, USERNAME, PASSWORD);
    const answering = Promise.withResolvers<void>();
    onRelayChange = async () => {
      await sync();
      // Such as a speech backend or worktree setting changing meanwhile.
      await sync();
      await answering.promise;
    };
    const closed = closeOf(phone);
    const answer = caller.request("PUT", CONFIRMED, { enabled: false });
    await vi.waitFor(() =>
      expect(appRelay.getState().status).toBe("disconnected"),
    );
    answering.resolve();
    expect(await answer).toMatchObject({ status: 200 });
    await closed;
    // ws closes again itself when the other end answers the close.
    expect(new Set(closeReasons)).toEqual(new Set(["4001 Relay disabled"]));
  });

  it("refuses a socket handed over while the relay was being turned off", async () => {
    beforeHandoff = () => service.setRelayEnabled(false);
    const phone = await dial();
    await expect(srpLogin(phone, USERNAME, PASSWORD)).rejects.toThrow(
      "SRP socket closed",
    );
  });

  it("keeps live relay logins when Remote Access is only disabled", async () => {
    const phone = await dial();
    const owner = await srpLogin(phone, USERNAME, PASSWORD);
    await service.disable();
    await sync();
    expect(appRelay.getState().status).toBe("disconnected");
    expect(
      await owner.request("GET", "/api/remote-access/config"),
    ).toMatchObject({ status: 200, body: { enabled: false } });
  });

  it("never reconnects from a start that a later stop overtook", async () => {
    const started = vi.spyOn(appRelay, "start");
    const compatibility = Promise.withResolvers<void>();
    beforeStart = () => compatibility.promise;
    const starting = sync();
    await service.setRelayEnabled(false);
    await sync();
    // Back on in the saved config, but nobody has asked to connect yet, so
    // only the overtaken start could.
    await service.setRelayEnabled(true);
    compatibility.resolve();
    await starting;
    expect(started).not.toHaveBeenCalled();
    expect(appRelay.getState().status).toBe("disconnected");
  });

  it("stops relay clients and closes claimed sockets on stopOnly even with active config", async () => {
    const phone = await dial();
    await srpLogin(phone, USERNAME, PASSWORD);
    const closed = closeOf(phone);
    await sync({ stopOnly: true });
    await closed;
    expect(appRelay.getState().status).toBe("disconnected");
    expect(speechRelay.getState().status).toBe("disconnected");
    expect(service.getActiveRelayConfig()).not.toBeNull();
  });
});
