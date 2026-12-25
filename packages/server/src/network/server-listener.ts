import { createServer as createHttpsServer } from "node:https";
import { serve } from "@hono/node-server";
import { WebSocketServer } from "ws";
import type { AppResult } from "../app-result.js";
import {
  type FrontendProxy,
  attachUnifiedUpgradeHandler,
} from "../frontend/index.js";
import type { PeerAccessManager } from "../peer-api/manager.js";
import { configureInboundWebSocketMessageLimit } from "../websocketLimits.js";
import type { ListenerFactory } from "./listeners.js";

/** Listeners that serve the app over HTTP(S) with WebSocket upgrades. */
export function createServerListenerFactory({
  app,
  artifactServer,
  peerAccess,
  frontendProxy,
  tlsOptions,
  serverProtocol,
}: Pick<AppResult, "app" | "artifactServer"> & {
  peerAccess: PeerAccessManager;
  frontendProxy: FrontendProxy | undefined;
  tlsOptions: { key: Buffer; cert: Buffer } | undefined;
  serverProtocol: string;
}): ListenerFactory {
  // Helper to create a server with WebSocket support
  function createServer(
    port: number,
    hostname: string,
    onReady?: (info: { port: number }) => void,
    options?: { fatalOnError?: boolean },
  ): ReturnType<typeof serve> {
    const { fatalOnError = false } = options ?? {};
    // Each listener owns its WebSocket server: closing an old network binding
    // must not close admission on another listener's sockets.
    const wss = new WebSocketServer({ noServer: true });
    configureInboundWebSocketMessageLimit(wss);
    const server = tlsOptions
      ? serve(
          {
            fetch: app.fetch,
            websocket: { server: wss },
            port,
            hostname,
            createServer: createHttpsServer,
            serverOptions: tlsOptions,
          },
          onReady,
        )
      : serve(
          { fetch: app.fetch, websocket: { server: wss }, port, hostname },
          onReady,
        );

    server.on("error", (error: unknown) => {
      const err = error as NodeJS.ErrnoException;
      const listenUrl = `${serverProtocol}://${hostname}:${port}`;
      console.error(
        `[Server] Failed to bind ${listenUrl}: ${err.message ?? "Unknown error"}`,
      );
      if (err.code === "EADDRINUSE") {
        console.error(
          `[Server] Port ${port} is already in use. Stop the existing process or run with a different PORT.`,
        );
      }
      if (fatalOnError) {
        process.exit(1);
      }
    });

    attachUnifiedUpgradeHandler(server, {
      peerUpgrade: (request, socket, head) =>
        peerAccess?.handleUpgrade(request, socket, head) ?? false,
      appUpgrade: (request, socket, head) =>
        artifactServer.handleUpgrade(request, socket, head),
      frontendProxy,
      isApiPath: (urlPath) => urlPath.startsWith("/api"),
    });
    return server;
  }

  return ({ host, port }, { fatalOnError, onReady }) =>
    createServer(port, host, onReady, { fatalOnError });
}
