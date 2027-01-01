import { chmod, rm } from "node:fs/promises";
import { type Server, type Socket, connect, createServer } from "node:net";
import type { TimedAccessService } from "./TimedAccessService.js";
import {
  MAX_WAIT_REQUEST_BYTES,
  type WaitReply,
  parseWaitRequest,
  waitSocketPath,
} from "./wait-protocol.js";

const MAX_WAITING_COMMANDS = 64;
const REQUEST_TIMEOUT_MS = 5_000;

function serve(socket: Socket, service: TimedAccessService) {
  const abort = new AbortController();
  const send = (reply: WaitReply) => {
    if (!socket.destroyed) socket.write(`${JSON.stringify(reply)}\n`);
  };
  let received = "";
  let started = false;
  socket.setEncoding("utf8");
  // Cleared once the request is read; waiting itself lasts as long as the
  // command does.
  socket.setTimeout(REQUEST_TIMEOUT_MS, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  socket.on("close", () => abort.abort());
  socket.on("data", (chunk: string) => {
    if (started) return;
    received += chunk;
    const end = received.indexOf("\n");
    if (end < 0) {
      if (received.length > MAX_WAIT_REQUEST_BYTES) socket.destroy();
      return;
    }
    started = true;
    socket.setTimeout(0);
    const request = parseWaitRequest(received.slice(0, end));
    if (!request) {
      send({ state: "unavailable" });
      socket.end();
      return;
    }
    void service
      .wait(request.access, {
        sessionId: request.sessionId,
        signal: abort.signal,
        onWaiting: () => send({ state: "waiting" }),
      })
      .catch((): WaitReply => ({ state: "unavailable" }))
      .then((outcome) => {
        send(outcome);
        socket.end();
      });
  });
}

function answers(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(path);
    probe.once("connect", () => {
      probe.destroy();
      resolve(true);
    });
    probe.once("error", () => resolve(false));
  });
}

/**
 * Listen for waiting commands. Null where a private socket is unavailable:
 * Windows, a path over the platform limit, or another server on this data
 * directory. The panel works without it.
 */
export async function startWaitServer(
  dataDir: string,
  service: TimedAccessService,
): Promise<{ close(): Promise<void> } | null> {
  if (process.platform === "win32") return null;
  const path = waitSocketPath(dataDir);
  if (await answers(path)) return null;
  await rm(path, { force: true });
  const sockets = new Set<Socket>();
  const server: Server = createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    serve(socket, service);
  });
  server.maxConnections = MAX_WAITING_COMMANDS;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
  await chmod(path, 0o600);
  server.unref();
  return {
    async close() {
      const closed = new Promise<void>((resolve) =>
        server.close(() => resolve()),
      );
      for (const socket of sockets) socket.destroy();
      await closed;
    },
  };
}
