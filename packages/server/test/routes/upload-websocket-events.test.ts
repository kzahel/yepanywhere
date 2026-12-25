import type { UploadCompleteMessage } from "@yep-anywhere/shared";
import type { WSContext, WSMessageReceive } from "hono/ws";
import { describe, expect, it, vi } from "vitest";
import {
  createUploadWebSocketEvents,
  type UploadWebSocketBackend,
} from "../../src/routes/upload-websocket-events.js";

const start = JSON.stringify({ type: "start", name: "a.txt", size: 4 });
const end = JSON.stringify({ type: "end" });

function connect(overrides: Partial<UploadWebSocketBackend> = {}) {
  const calls: string[] = [];
  const sent: Array<Record<string, unknown>> = [];
  let uploads = 0;
  let bytes = 0;
  const backend: UploadWebSocketBackend = {
    startUpload: async () => {
      // A real start does I/O; chunks sent meanwhile must wait for it.
      await new Promise((resolve) => setImmediate(resolve));
      uploads += 1;
      calls.push(`start u${uploads}`);
      return { uploadId: `u${uploads}` };
    },
    writeChunk: async (id, chunk) => {
      calls.push(`write ${id} ${chunk.toString("utf8")}`);
      bytes += chunk.length;
      return bytes;
    },
    completeUpload: async (id) => {
      calls.push(`complete ${id}`);
      return { type: "complete" } as UploadCompleteMessage;
    },
    cancelUpload: async (id) => {
      calls.push(`cancel ${id}`);
    },
    ...overrides,
  };
  const events = createUploadWebSocketEvents(
    async () => true,
    "invalid",
    backend,
  );
  const ws = new Proxy({} as WSContext, {
    get: (_target, key) =>
      key === "send"
        ? (message: string) => sent.push(JSON.parse(message))
        : vi.fn(),
  });
  events.onOpen?.(new Event("open"), ws);
  return {
    calls,
    sent,
    send: (...frames: WSMessageReceive[]) => {
      for (const data of frames)
        events.onMessage?.(new MessageEvent("message", { data }), ws);
    },
    // Node 22 has no CloseEvent.
    close: async () => events.onClose?.(new Event("close") as CloseEvent, ws),
  };
}

const bytesOf = (text: string) => new TextEncoder().encode(text).buffer;

describe("upload websocket events", () => {
  it("serializes frames behind a pending start and cancels an unfinished upload on close", async () => {
    const socket = connect();
    socket.send(start, bytesOf("one"), new Blob(["two"]), "three");
    await socket.close();
    expect(socket.calls).toEqual([
      "start u1",
      "write u1 one",
      "write u1 two",
      "write u1 three",
      "cancel u1",
    ]);
    expect(socket.sent).toEqual([]);
  });

  it("reads control messages from binary frames and malformed JSON as file bytes", async () => {
    const socket = connect();
    socket.send(bytesOf(start), "{not json", new Blob([` ${end}\n`]));
    await socket.close();
    expect(socket.calls).toEqual([
      "start u1",
      "write u1 {not json",
      "complete u1",
    ]);
    expect(socket.sent).toEqual([{ type: "complete" }]);
  });

  it("cancels a failed write, names a full disk, and refuses later chunks", async () => {
    const socket = connect({
      writeChunk: async () => {
        throw Object.assign(new Error("no space"), { code: "ENOSPC" });
      },
    });
    socket.send(start, "one", "two", end);
    await socket.close();
    expect(socket.calls).toEqual(["start u1", "cancel u1"]);
    expect(socket.sent).toEqual([
      { type: "error", message: "no space", code: "DISK_FULL" },
      {
        type: "error",
        message: "No upload started - send start message first",
        code: "NO_UPLOAD",
      },
      { type: "error", message: "No upload in progress", code: "NO_UPLOAD" },
    ]);
  });

  it("replaces an upload still in progress when another starts", async () => {
    const socket = connect();
    socket.send(start, start, end);
    await socket.close();
    expect(socket.calls).toEqual([
      "start u1",
      "cancel u1",
      "start u2",
      "complete u2",
    ]);
  });
});
