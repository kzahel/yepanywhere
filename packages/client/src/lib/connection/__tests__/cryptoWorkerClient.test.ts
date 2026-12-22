// @vitest-environment node

import {
  BinaryFormat,
  encodeResponseChunkPayload,
  encodeUploadChunkPayload,
} from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SecureConnection } from "../SecureConnection";
import type { SecureConnectionSocket } from "../SecureConnectionSocket";
import {
  type CryptoReply,
  type CryptoRequest,
  createCryptoWorkerHandler,
} from "../cryptoWorker";
import { CryptoWorkerClient } from "../cryptoWorkerClient";
import {
  decryptBinaryEnvelopeRaw,
  encryptBytesToBinaryEnvelope,
  encryptToBinaryEnvelope,
} from "../nacl-wrapper";

import { ScriptedResumeSocket, resumeSession } from "./ScriptedResumeSocket";

const KEY = new Uint8Array(32).fill(7);
const OTHER_KEY = new Uint8Array(32).fill(8);
const REQUEST_ID = "3f1b2a4c-5d6e-4f70-8a9b-0c1d2e3f4a5b";
const JSON_PAYLOAD = JSON.stringify({
  seq: 0,
  msg: { type: "ping", id: "one" },
});

class ScriptedWorker {
  static latest: ScriptedWorker | undefined;
  onmessage?: (event: { data: CryptoReply }) => void;
  onerror?: (event: { preventDefault(): void }) => void;
  paused = false;
  requests: CryptoRequest[] = [];
  terminate = vi.fn();

  private readonly handle = createCryptoWorkerHandler((data, transfer) => {
    this.onmessage?.({ data: structuredClone(data, { transfer }) });
  });

  constructor() {
    ScriptedWorker.latest = this;
  }

  resume(request: CryptoRequest): void {
    this.handle(request);
  }

  postMessage(data: CryptoRequest, transfer: Transferable[] = []): void {
    const request = structuredClone(data, { transfer });
    this.requests.push(request);
    if (request.type === "setKey" || !this.paused) {
      queueMicrotask(() => this.handle(request));
    }
  }
}

function createSocket() {
  const frames: ArrayBuffer[] = [];
  const socket = {
    bufferedAmount: 0,
    binaryType: "arraybuffer",
    readyState: 1,
    onclose: null,
    onerror: null,
    onmessage: null,
    close: vi.fn(() => {
      socket.readyState = 3;
    }),
    send: vi.fn((data) => {
      frames.push(data);
    }),
  } satisfies SecureConnectionSocket;
  return { socket, frames };
}

describe("secure transport crypto worker", () => {
  beforeEach(() => {
    ScriptedWorker.latest = undefined;
    vi.stubGlobal("Worker", ScriptedWorker);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("interoperates with synchronous JSON, upload and response-chunk envelopes", async () => {
    const client = new CryptoWorkerClient();
    const { socket, frames } = createSocket();
    const upload = encodeUploadChunkPayload(
      REQUEST_ID,
      32,
      new Uint8Array([4, 5, 6]),
    );
    const chunk = encodeResponseChunkPayload(
      5,
      REQUEST_ID,
      new Uint8Array(128 * 1024).fill(42),
    );
    client.setKey(KEY);
    expect(ScriptedWorker.latest).toBeUndefined();

    const json = await client.decrypt(
      new Uint8Array(encryptToBinaryEnvelope(JSON_PAYLOAD, KEY)),
    );
    expect(json?.format).toBe(BinaryFormat.JSON);
    expect(new TextDecoder().decode(json?.payload)).toBe(JSON_PAYLOAD);
    const response = await client.decrypt(
      new Uint8Array(
        encryptBytesToBinaryEnvelope(chunk, BinaryFormat.RESPONSE_CHUNK, KEY),
      ),
    );
    expect(response?.format).toBe(BinaryFormat.RESPONSE_CHUNK);
    expect(Buffer.compare(response!.payload, chunk)).toBe(0);

    await client.send(socket, JSON_PAYLOAD);
    await client.send(socket, {
      data: upload,
      format: BinaryFormat.BINARY_UPLOAD,
    });
    const [jsonFrame, uploadFrame] = frames;
    expect(decryptBinaryEnvelopeRaw(jsonFrame!, KEY)).toEqual(json);
    expect(decryptBinaryEnvelopeRaw(uploadFrame!, KEY)).toEqual({
      format: BinaryFormat.BINARY_UPLOAD,
      payload: upload,
    });
    client.setKey(null);
  });

  it.each([
    ["missing", undefined],
    [
      "constructor failure",
      class {
        constructor() {
          throw new Error("Workers disabled");
        }
      },
    ],
  ])(
    "keeps sends synchronous and decrypts when the worker is %s",
    async (_label, worker) => {
      vi.stubGlobal("Worker", worker);
      const client = new CryptoWorkerClient();
      const { socket, frames } = createSocket();
      client.setKey(KEY);
      expect(client.send(socket, JSON_PAYLOAD)).toBeUndefined();
      expect(frames).toHaveLength(1);
      const envelope = await client.decrypt(new Uint8Array(frames[0]!));
      expect(new TextDecoder().decode(envelope?.payload)).toBe(JSON_PAYLOAD);
    },
  );

  it("preserves FIFO when a worker fails with transferred work in flight", async () => {
    const client = new CryptoWorkerClient();
    const { socket, frames } = createSocket();
    client.setKey(KEY);
    const incoming = await client.decrypt(
      new Uint8Array(encryptToBinaryEnvelope(JSON_PAYLOAD, KEY)),
    );
    const worker = ScriptedWorker.latest!;
    worker.paused = true;

    const pendingDecrypt = client.decrypt(
      new Uint8Array(encryptToBinaryEnvelope(JSON_PAYLOAD, KEY)),
    );
    const writes = [
      client.send(socket, {
        data: new Uint8Array([12]),
        format: BinaryFormat.BINARY_UPLOAD,
      }),
      client.send(socket, JSON_PAYLOAD),
      client.send(socket, JSON_PAYLOAD.replace('"seq":0', '"seq":1')),
    ];
    expect(frames).toHaveLength(0);
    worker.onerror?.({ preventDefault() {} });
    writes.push(
      client.send(socket, JSON_PAYLOAD.replace('"seq":0', '"seq":2')),
    );

    expect(await pendingDecrypt).toEqual(incoming);
    await Promise.all(writes);
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(
      frames.map((frame) => {
        const { format, payload } = decryptBinaryEnvelopeRaw(frame, KEY)!;
        return format === BinaryFormat.JSON
          ? JSON.parse(new TextDecoder().decode(payload)).seq
          : payload[0];
      }),
    ).toEqual([12, 0, 1, 2]);

    client.setKey(OTHER_KEY);
    await client.send(socket, JSON_PAYLOAD);
    expect(ScriptedWorker.latest).not.toBe(worker);
    expect(decryptBinaryEnvelopeRaw(frames.at(-1)!, OTHER_KEY)?.format).toBe(
      BinaryFormat.JSON,
    );
    client.setKey(null);
  });

  it("handles incoming chunks and control frames in arrival order", async () => {
    const conn = new SecureConnection("ws://localhost", "user", "password");
    const { socket } = createSocket();
    const received: string[] = [];
    const transport = conn as unknown as {
      ws: SecureConnectionSocket;
      sessionKey: Uint8Array;
      enqueueInboundMessage: (data: ArrayBuffer) => void;
      inboundQueue: Promise<void>;
      protocol: {
        handleResponseChunk: (id: string, data: Uint8Array) => void;
        routeMessage: (message: { id: string }) => void;
      };
    };
    transport.ws = socket;
    transport.sessionKey = KEY;
    vi.spyOn(transport.protocol, "handleResponseChunk").mockImplementation(
      (_id, data) => {
        received.push(`chunk-${data[0]}`);
      },
    );
    vi.spyOn(transport.protocol, "routeMessage").mockImplementation(
      (message) => {
        received.push(message.id);
      },
    );
    conn.sendMessage({ type: "ping", id: "start-worker" });
    const worker = ScriptedWorker.latest!;
    worker.paused = true;
    transport.enqueueInboundMessage(
      encryptBytesToBinaryEnvelope(
        encodeResponseChunkPayload(0, REQUEST_ID, new Uint8Array([5])),
        BinaryFormat.RESPONSE_CHUNK,
        KEY,
      ),
    );
    transport.enqueueInboundMessage(
      encryptToBinaryEnvelope(
        JSON.stringify({ seq: 1, msg: { type: "pong", id: "control" } }),
        KEY,
      ),
    );
    await Promise.resolve();
    const requests = () =>
      worker.requests.filter((request) => request.type === "decrypt");
    expect(requests()).toHaveLength(1);
    worker.paused = false;
    worker.resume(requests()[0]!);
    await transport.inboundQueue;
    expect(received).toEqual(["chunk-5", "control"]);
    expect(socket.close).not.toHaveBeenCalled();
    conn.close();
  });

  it.each([false, true])(
    "handles a remote close with a paused worker (force reconnect: %s)",
    async (forceReconnect) => {
      const socket = new ScriptedResumeSocket();
      const nextSocket = new ScriptedResumeSocket();
      const openSocket = vi.fn(async () => nextSocket);
      const onDisconnect = vi.fn();
      const conn = await SecureConnection.forResumeOnlyWithSocket(
        socket,
        resumeSession,
        { onDisconnect },
        { relayUrl: "ws://relay", relayUsername: "test-host", openSocket },
      );
      const worker = ScriptedWorker.latest!;
      const receive = socket.onmessage;
      const socketClosed = new Promise<void>((resolve) => {
        socket.onmessage = (event) => {
          worker.paused = true;
          receive?.(event);
          queueMicrotask(() => {
            socket.close(4004, "Security client revoked");
            resolve();
          });
        };
      });

      const response = conn.fetch("/api/test", { method: "DELETE" });
      void response.catch(() => undefined);
      await socketClosed;
      expect(() => conn.sendMessage({ type: "ping", id: "closed" })).toThrow(
        "WebSocket not connected",
      );
      const decrypt = worker.requests.find(
        (request) => request.type === "decrypt",
      );
      expect(decrypt).toBeDefined();

      if (forceReconnect) {
        await conn.forceReconnect();
        await expect(response).rejects.toThrow(/reconnect/i);
        expect(openSocket).toHaveBeenCalledOnce();
        expect(onDisconnect).not.toHaveBeenCalled();
        await expect(conn.fetch("/api/test")).resolves.toEqual({
          authenticated: true,
        });
        conn.close();
      } else {
        worker.resume(decrypt!);
        await expect(response).resolves.toEqual({ authenticated: true });
        expect(onDisconnect).toHaveBeenCalledOnce();
      }
      expect(worker.terminate).toHaveBeenCalledOnce();
    },
  );

  it("assigns consecutive sequences and drops pending sends when the connection closes", async () => {
    const conn = new SecureConnection("ws://localhost", "user", "password");
    const transport = conn as unknown as {
      ws: SecureConnectionSocket;
      sessionKey: Uint8Array;
    };
    const first = createSocket();
    transport.ws = first.socket;
    transport.sessionKey = KEY;
    conn.sendMessage({ type: "ping", id: "one" });
    conn.sendMessage({ type: "ping", id: "two" });
    await vi.waitFor(() => expect(first.frames).toHaveLength(2));
    expect(
      first.frames.map((frame) => {
        const { payload } = decryptBinaryEnvelopeRaw(frame, KEY)!;
        return JSON.parse(new TextDecoder().decode(payload));
      }),
    ).toEqual([
      { seq: 0, msg: { type: "ping", id: "one" } },
      { seq: 1, msg: { type: "ping", id: "two" } },
    ]);

    const oldWorker = ScriptedWorker.latest!;
    oldWorker.paused = true;
    conn.sendMessage({ type: "ping", id: "stale-in-flight" });
    conn.sendMessage({ type: "ping", id: "stale-queued" });
    conn.close();
    expect(oldWorker.terminate).toHaveBeenCalledOnce();
    expect(oldWorker.requests.at(-1)).toEqual({ type: "setKey", key: null });

    const second = createSocket();
    transport.ws = second.socket;
    transport.sessionKey = OTHER_KEY;
    conn.sendMessage({ type: "ping", id: "new" });
    await vi.waitFor(() => expect(second.frames).toHaveLength(1));
    expect(first.frames).toHaveLength(2);
    expect(decryptBinaryEnvelopeRaw(second.frames[0]!, KEY)).toBeNull();
    const { payload } = decryptBinaryEnvelopeRaw(second.frames[0]!, OTHER_KEY)!;
    expect(JSON.parse(new TextDecoder().decode(payload))).toEqual({
      seq: 0,
      msg: { type: "ping", id: "new" },
    });
    conn.close();
  });
});
