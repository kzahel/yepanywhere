import type { HttpBindings } from "@hono/node-server";
import {
  BinaryFormat,
  RELAY_RESPONSE_STREAM_CHUNK_BYTES,
  decodeResponseChunkPayload,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decryptBinaryEnvelopeRaw } from "../../src/crypto/index.js";
import { getAuthenticatedSrpTransport } from "../../src/middleware/authenticated-transport.js";
import {
  cleanupConnectionState,
  createConnectionState,
} from "../../src/routes/ws-relay-connection-lifecycle.js";
import {
  createSendFn,
  handleRequest,
} from "../../src/routes/ws-relay-handlers.js";
import { handleResponseStreamCancel } from "../../src/routes/ws-relay-response-stream.js";

const REQUEST_ID = "3f1b2a4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const KEY = new Uint8Array(32).fill(7);

function setup() {
  let bufferedAmount = 0;
  const wire: Array<{ seq: number; value: string | number }> = [];
  const state = createConnectionState();
  state.authState = "authenticated";
  state.sessionKey = KEY;
  state.srpPrincipal = { kind: "owner", credentialSalt: "salt" };
  const socket = {
    isOpen: () => !state.cleanupStarted,
    bufferedAmount: () => bufferedAmount,
    send: (data: string | ArrayBuffer | Uint8Array) => {
      if (typeof data === "string") throw new Error("Expected encrypted frame");
      const { format, payload } = decryptBinaryEnvelopeRaw(data, KEY)!;
      if (format === BinaryFormat.RESPONSE_CHUNK) {
        const { seq, data } = decodeResponseChunkPayload(payload);
        wire.push({ seq, value: data[0]! });
      } else {
        const { seq, msg } = JSON.parse(new TextDecoder().decode(payload));
        wire.push({ seq, value: msg.id });
      }
    },
    close: () => cleanupConnectionState(state),
  };
  const send = createSendFn(socket, state);
  return {
    send,
    socket,
    state,
    wire,
    setBufferedAmount: (value: number) => {
      bufferedAmount = value;
    },
    chunk: (index: number) =>
      send.sendResponseChunk!(
        REQUEST_ID,
        new Uint8Array(128 * 1024).fill(index),
      ),
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("relay outbound frame priority", () => {
  it("lets control frames preempt queued chunks and assigns sequences in wire order", async () => {
    vi.useFakeTimers({ toFake: ["setImmediate", "clearImmediate"] });
    const { send, state, wire, chunk } = setup();
    send({ type: "pong", id: "idle" });
    expect(wire).toEqual([{ seq: 0, value: "idle" }]);

    expect(chunk(1)).toBe(true);
    expect(chunk(2)).toBe(true);
    expect(chunk(3)).toBe(true);
    expect(state.nextOutboundSeq).toBe(2);
    send({ type: "pong", id: "interactive" });
    expect(wire.at(-1)).toEqual({ seq: 2, value: "interactive" });

    await vi.advanceTimersToNextTimerAsync();
    expect(wire.at(-1)).toEqual({ seq: 3, value: 2 });
    send.sendValidatedJsonResponse!({
      type: "response",
      id: "fast-json",
      status: 200,
      bodyBytes: new TextEncoder().encode("{}"),
      bodyText: "{}",
    });
    await vi.runAllTimersAsync();
    expect(wire).toEqual([
      { seq: 0, value: "idle" },
      { seq: 1, value: 1 },
      { seq: 2, value: "interactive" },
      { seq: 3, value: 2 },
      { seq: 4, value: "fast-json" },
      { seq: 5, value: 3 },
    ]);
  });

  it("waits for buffered data to drain and clears owned work when the socket closes", async () => {
    vi.useFakeTimers();
    const { send, state, wire, setBufferedAmount, chunk } = setup();
    setBufferedAmount(256 * 1024);
    expect(chunk(1)).toBe(true);
    send({ type: "pong", id: "queued" });
    await vi.advanceTimersToNextTimerAsync();
    expect(wire).toEqual([]);
    expect(state.nextOutboundSeq).toBe(0);

    setBufferedAmount(0);
    await vi.advanceTimersToNextTimerAsync();
    expect(wire).toEqual([
      { seq: 0, value: "queued" },
      { seq: 1, value: 1 },
    ]);

    expect(chunk(2)).toBe(true);
    const drained = state.outbound?.waitForChunks(REQUEST_ID);
    expect(drained).toBeDefined();
    cleanupConnectionState(state);
    await drained;
    expect(vi.getTimerCount()).toBe(0);
    await vi.runAllTimersAsync();
    expect(chunk(3)).toBe(false);
    expect(wire).toHaveLength(2);
  });

  it.each(["closeAfterResponse", "deferAfterResponse"] as const)(
    "emits a backpressured response before %s closes the socket",
    async (closeMode) => {
      vi.useFakeTimers();
      const { send, socket, state, wire, setBufferedAmount } = setup();
      state.username = "reader";
      state.sessionId = "session";
      state.transportNonce = "nonce";
      state.authenticationMethod = "srp-resume";
      setBufferedAmount(256 * 1024);

      const app = new Hono<{ Bindings: HttpBindings }>();
      app.delete("/api/revoke", (c) => {
        const transport = getAuthenticatedSrpTransport(c.env)!;
        if (closeMode === "deferAfterResponse") {
          transport.deferAfterResponse(transport.closeConnection);
        } else {
          transport.closeAfterResponse();
        }
        return c.json({ revoked: true });
      });
      const close = vi.spyOn(socket, "close");
      const request = handleRequest(
        {
          type: "request",
          id: REQUEST_ID,
          method: "DELETE",
          path: "/api/revoke",
        },
        send,
        socket,
        app,
        "http://localhost",
        state,
      );
      await vi.advanceTimersByTimeAsync(1);
      expect(wire).toEqual([]);
      expect(close).not.toHaveBeenCalled();

      setBufferedAmount(0);
      await vi.runAllTimersAsync();
      await request;
      expect(wire).toEqual([{ seq: 0, value: REQUEST_ID }]);
      expect(close).toHaveBeenCalledOnce();
      expect(state.cleanupStarted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("bounds a stalled control drain and clears its deadline on close", async () => {
    vi.useFakeTimers();
    const { send, state, wire, setBufferedAmount } = setup();
    setBufferedAmount(256 * 1024);
    send({ type: "pong", id: "blocked" });
    const settled = vi.fn();
    const timedOut = state.outbound!.waitForControl(500).then(settled);

    await vi.advanceTimersByTimeAsync(499);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await timedOut;
    expect(settled).toHaveBeenCalledOnce();
    expect(wire).toEqual([]);

    const interrupted = state.outbound!.waitForControl(500);
    cleanupConnectionState(state);
    await interrupted;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("drops queued browser response chunks even after the body has been read", async () => {
    vi.useFakeTimers();
    const { send, socket, state, wire, setBufferedAmount } = setup();
    setBufferedAmount(256 * 1024);
    const size = 2 * RELAY_RESPONSE_STREAM_CHUNK_BYTES;
    const app = new Hono<{ Bindings: HttpBindings }>();
    app.get(
      "/api/file",
      () =>
        new Response(new Uint8Array(size), {
          headers: { "Content-Type": "video/mp4" },
        }),
    );
    const request = handleRequest(
      {
        type: "request",
        id: REQUEST_ID,
        method: "GET",
        path: "/api/file",
        stream: true,
      },
      send,
      socket,
      app,
      "http://localhost",
      state,
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(state.responseStreams.get(REQUEST_ID)).toMatchObject({
      ended: true,
      sentBytes: size,
    });
    handleResponseStreamCancel(state, REQUEST_ID);

    setBufferedAmount(0);
    await vi.runAllTimersAsync();
    await request;
    expect(wire).toEqual([{ seq: 0, value: REQUEST_ID }]);
    expect(state.responseStreams.size).toBe(0);
  });

  it("returns false and releases the socket when an immediate chunk send fails", () => {
    const { socket, state, chunk } = setup();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(socket, "send").mockImplementation(() => {
      throw new Error("Send failed");
    });
    expect(chunk(1)).toBe(false);
    expect(chunk(2)).toBe(false);
    expect(state.cleanupStarted).toBe(true);
    expect(warn).toHaveBeenCalledOnce();
  });
});
