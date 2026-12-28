import { randomUUID } from "node:crypto";
import type { WSContext, WSEvents } from "hono/ws";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTHENTICATION_DEADLINE_MS } from "../../src/routes/ws-auth-deadline.js";
import {
  type WsRelayDeps,
  createWsRelayRoutes,
} from "../../src/routes/ws-relay.js";

describe("login deadline of an SRP-only socket", () => {
  let releaseShare: () => void;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** An upgraded direct socket, admitted by `remoteAccessEnabled` policy. */
  function open(remoteAccessEnabled = true) {
    const share = Promise.withResolvers<void>();
    releaseShare = share.resolve;
    const app = new Hono();
    app.get("/public-api/shares/:secret", async (c) => {
      await share.promise;
      return c.json({ ok: true });
    });
    const events = createWsRelayRoutes({
      upgradeWebSocket: (create: unknown) => create,
      app,
      baseUrl: "http://localhost:0",
      remoteAccessService: { isEnabled: () => remoteAccessEnabled },
    } as unknown as WsRelayDeps)({
      req: { header: () => undefined, url: "http://yep.example/api/ws" },
      get: () => undefined,
      env: { incoming: { socket: { remoteAddress: "203.0.113.9" } } },
    }) as WSEvents;
    const socket = { readyState: 1, send: vi.fn(), close: vi.fn() };
    const ws = socket as unknown as WSContext;
    events.onOpen!(new Event("open"), ws);
    return {
      socket,
      disconnect: () => events.onClose!({} as CloseEvent, ws),
      readShare: () =>
        events.onMessage!(
          new MessageEvent("message", {
            data: JSON.stringify({
              type: "request",
              id: randomUUID(),
              method: "GET",
              path: "/public-api/shares/secret",
            }),
          }),
          ws,
        ),
    };
  }
  const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);

  it("closes one that never logs in, and only one that has to", async () => {
    const { socket } = open();
    const trusted = open(false);
    await pass(AUTHENTICATION_DEADLINE_MS - 1);
    expect(socket.close).not.toHaveBeenCalled();
    await pass(1);
    expect(socket.close).toHaveBeenCalledWith(4008, "Authentication timeout");
    expect(trusted.socket.close).not.toHaveBeenCalled();
  });

  it("leaves no timer behind a closed socket", () => {
    open().disconnect();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for a public-share read, then starts over", async () => {
    const { socket, readShare } = open();
    readShare();
    await pass(AUTHENTICATION_DEADLINE_MS * 2);
    expect(socket.close).not.toHaveBeenCalled();
    releaseShare();
    await pass(AUTHENTICATION_DEADLINE_MS - 1);
    expect(socket.send).toHaveBeenCalledTimes(1);
    expect(socket.close).not.toHaveBeenCalled();
    await pass(1);
    expect(socket.close).toHaveBeenCalledWith(4008, "Authentication timeout");
  });
});
