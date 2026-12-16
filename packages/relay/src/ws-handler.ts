import {
  DEFAULT_RELAY_CHANNEL,
  RELAY_WAITING_POOL_CAPABILITY,
  type RelayChannel,
  type RelayClientConnected,
  type RelayClientError,
  type RelayServerRegistered,
  type RelayServerRejected,
  isRelayClientChannelConnect,
  isRelayClientConnect,
  isRelayServerChannelRegister,
  isRelayServerRegister,
} from "@yep-anywhere/shared";
import type { Logger } from "pino";
import type { RawData, WebSocket } from "ws";
import type { RelayConfig } from "./config.js";
import type {
  ConnectedConnectionResult,
  ConnectionManager,
} from "./connections.js";
import type { RelaySecurityAlertSink } from "./security-alerts.js";
import type { RelayTelemetryRecorder } from "./telemetry.js";

/** State for each WebSocket connection */
interface ConnectionState {
  /** Effective client IP kept in memory only for threshold-triggered security alerts. */
  clientIp?: string;
  /** Username this connection is associated with (after registration) */
  username?: string;
  /** Relay channel this connection is associated with. */
  channel?: RelayChannel;
  /** Whether this is a server connection (vs client) */
  isServer?: boolean;
  /** Whether this connection has been paired */
  paired: boolean;
  /** Ping interval timer */
  pingInterval?: ReturnType<typeof setInterval>;
  /** Pong timeout timer */
  pongTimeout?: ReturnType<typeof setTimeout>;
  /** Last pong received */
  lastPong?: number;
}

/** Track connection state by WebSocket */
const connectionStates = new WeakMap<WebSocket, ConnectionState>();

interface WsHandlerHooks {
  onProtocolAccepted?: (ws: WebSocket) => void;
}

function getState(ws: WebSocket): ConnectionState {
  let state = connectionStates.get(ws);
  if (!state) {
    state = { paired: false };
    connectionStates.set(ws, state);
  }
  return state;
}

/**
 * Creates the WebSocket message handler for the relay.
 */
export function createWsHandler(
  connectionManager: ConnectionManager,
  config: RelayConfig,
  logger: Logger,
  telemetry: RelayTelemetryRecorder,
  hooks: WsHandlerHooks = {},
  securityAlerts?: RelaySecurityAlertSink,
) {
  function sendJson(ws: WebSocket, data: object): void {
    try {
      // Send as text frame (binary: false)
      ws.send(JSON.stringify(data), { binary: false });
    } catch (err) {
      logger.debug({ err }, "Failed to send message");
    }
  }

  function startPingInterval(ws: WebSocket, state: ConnectionState): void {
    // Only ping waiting connections (not paired)
    state.pingInterval = setInterval(() => {
      if (state.paired) {
        // Stop pinging paired connections
        if (state.pingInterval) {
          clearInterval(state.pingInterval);
          state.pingInterval = undefined;
        }
        return;
      }

      // Send WebSocket ping frame
      try {
        ws.ping();
      } catch {
        // Ignore ping errors
      }

      // Set pong timeout
      state.pongTimeout = setTimeout(() => {
        logger.debug(
          { username: state.username },
          "Pong timeout, closing connection",
        );
        try {
          ws.close(1000, "Pong timeout");
        } catch {
          // Ignore close errors
        }
      }, config.pongTimeoutMs);
    }, config.pingIntervalMs);
  }

  function stopPingInterval(state: ConnectionState): void {
    if (state.pingInterval) {
      clearInterval(state.pingInterval);
      state.pingInterval = undefined;
    }
    if (state.pongTimeout) {
      clearTimeout(state.pongTimeout);
      state.pongTimeout = undefined;
    }
  }

  function handlePong(state: ConnectionState): void {
    state.lastPong = Date.now();
    if (state.pongTimeout) {
      clearTimeout(state.pongTimeout);
      state.pongTimeout = undefined;
    }
  }

  return {
    onOpen(ws: WebSocket, clientIp?: string): void {
      logger.debug("WebSocket connection opened");
      if (clientIp) {
        getState(ws).clientIp = clientIp;
      }
    },

    onServerClaimed(ws: WebSocket): void {
      const state = getState(ws);
      state.paired = true;
      stopPingInterval(state);
    },

    onMessage(ws: WebSocket, data: RawData, isBinary: boolean): void {
      const state = getState(ws);

      // Debug logging
      const dataType = isBinary ? "binary" : "text";
      const size =
        data instanceof Buffer
          ? data.length
          : Array.isArray(data)
            ? data.reduce((sum, buf) => sum + buf.length, 0)
            : (data as ArrayBuffer).byteLength;
      logger.debug(
        { paired: state.paired, dataType, size, isServer: state.isServer },
        "onMessage received",
      );

      // Convert RawData to Buffer for consistent handling
      let buffer: Buffer;
      if (data instanceof Buffer) {
        buffer = data;
      } else if (Array.isArray(data)) {
        // Array of Buffers - concatenate
        buffer = Buffer.concat(data);
      } else {
        // ArrayBuffer - need to wrap in Uint8Array first
        buffer = Buffer.from(new Uint8Array(data));
      }

      // If already paired, forward everything preserving frame type
      if (state.paired) {
        connectionManager.forward(ws, buffer, isBinary);
        return;
      }

      // Before pairing, we only accept text frames with JSON protocol messages
      if (isBinary) {
        logger.debug("Received binary message before pairing, ignoring");
        return;
      }

      // Parse JSON message for protocol handling
      let msg: unknown;
      try {
        msg = JSON.parse(buffer.toString("utf8"));
      } catch {
        logger.debug("Failed to parse message as JSON");
        return;
      }

      // Handle server registration
      if (isRelayServerRegister(msg) || isRelayServerChannelRegister(msg)) {
        const channel = isRelayServerChannelRegister(msg)
          ? msg.channel
          : DEFAULT_RELAY_CHANNEL;
        const result = connectionManager.registerServer(
          ws,
          msg.username,
          msg.installId,
          {
            appVersion: msg.appVersion,
            resumeProtocolVersion: msg.resumeProtocolVersion,
            renderProtocolVersion: msg.renderProtocolVersion,
            remoteCompatibilityLevel: msg.remoteCompatibilityLevel,
            capabilities: msg.capabilities,
          },
          channel,
        );

        if (result === "registered") {
          state.username = msg.username;
          state.channel = channel;
          state.isServer = true;
          hooks.onProtocolAccepted?.(ws);
          const supportsWaitingPool =
            msg.capabilities?.includes(RELAY_WAITING_POOL_CAPABILITY) === true;
          const response: RelayServerRegistered = supportsWaitingPool
            ? {
                type: "server_registered",
                waitingPoolSize: connectionManager.getWaitingPoolSize(),
              }
            : { type: "server_registered" };
          sendJson(ws, response);

          // Start ping interval for waiting connections
          startPingInterval(ws, state);

          telemetry.record({
            event: "server_register",
            username: msg.username,
            installId: msg.installId,
            appVersion: msg.appVersion,
            resumeProtocolVersion: msg.resumeProtocolVersion,
            renderProtocolVersion: msg.renderProtocolVersion,
            remoteCompatibilityLevel: msg.remoteCompatibilityLevel,
            capabilities: msg.capabilities ? [...msg.capabilities] : undefined,
          });

          logger.info(
            {
              username: msg.username,
              channel,
              appVersion: msg.appVersion,
              resumeProtocolVersion: msg.resumeProtocolVersion,
              renderProtocolVersion: msg.renderProtocolVersion,
              remoteCompatibilityLevel: msg.remoteCompatibilityLevel,
              capabilities: msg.capabilities,
            },
            "Server registered",
          );

          // Pair any queued client waiting on this host's refill after sending server_registered.
          connectionManager.drainPendingClients(msg.username, channel);
        } else {
          const response: RelayServerRejected = {
            type: "server_rejected",
            reason: result,
          };
          sendJson(ws, response);
          logger.info(
            { username: msg.username, reason: result },
            "Server registration rejected",
          );
          // Close connection after rejection
          ws.close(1000, `Registration rejected: ${result}`);
        }
        return;
      }

      // Handle client connection
      if (isRelayClientConnect(msg) || isRelayClientChannelConnect(msg)) {
        const channel = isRelayClientChannelConnect(msg)
          ? msg.channel
          : DEFAULT_RELAY_CHANNEL;
        const completeClientConnected = (
          connected: ConnectedConnectionResult,
        ) => {
          state.username = msg.username;
          state.channel = channel;
          state.isServer = false;
          state.paired = true;
          hooks.onProtocolAccepted?.(ws);

          // Also mark the server as paired
          const serverState = getState(connected.serverWs);
          serverState.paired = true;
          serverState.channel = channel;

          // Stop ping interval on server (paired connections don't need keepalive from relay)
          stopPingInterval(serverState);

          const response: RelayClientConnected = { type: "client_connected" };
          sendJson(ws, response);

          telemetry.record({
            event: "client_connect_success",
            username: msg.username,
            installId: connected.server?.installId,
            appVersion: connected.server?.appVersion,
            resumeProtocolVersion: connected.server?.resumeProtocolVersion,
            renderProtocolVersion: connected.server?.renderProtocolVersion,
            remoteCompatibilityLevel:
              connected.server?.remoteCompatibilityLevel,
            capabilities: connected.server?.capabilities
              ? [...connected.server.capabilities]
              : undefined,
          });

          logger.info({ username: msg.username, channel }, "Pair connected");
        };
        const completeClientError = (
          reason: "server_offline" | "unknown_username",
        ) => {
          const response: RelayClientError = {
            type: "client_error",
            reason,
          };
          sendJson(ws, response);
          telemetry.record({
            event: "client_connect_error",
            username: msg.username,
            reason,
          });
          if (reason === "unknown_username" && state.clientIp) {
            securityAlerts?.recordUnknownUsername(state.clientIp, msg.username);
          }
          logger.info(
            { username: msg.username, channel, reason },
            "Client connection failed",
          );
          // Close connection after error
          ws.close(1000, `Connection failed: ${reason}`);
        };

        const result = connectionManager.connectClientChannel(
          ws,
          msg.username,
          channel,
        );

        if (result.status === "connected") {
          completeClientConnected(result);
        } else if (
          result.status === "server_offline" &&
          connectionManager.enqueuePendingClient(
            {
              key: ws,
              close: (code, reason) => ws.close(code, reason),
              send: (data, isBinary) => ws.send(data, { binary: isBinary }),
            },
            msg.username,
            channel,
            {
              onConnected: completeClientConnected,
              onError: completeClientError,
            },
          )
        ) {
          state.username = msg.username;
          state.channel = channel;
          state.isServer = false;
          hooks.onProtocolAccepted?.(ws);
        } else {
          completeClientError(result.status);
        }
        return;
      }

      // If server is waiting and receives a non-protocol message,
      // this means a client was paired and this is the first forwarded message
      if (state.isServer && state.username && !state.paired) {
        // This shouldn't happen - clients send client_connect first
        // But if we receive data before client_connect, treat it as claim detection
        logger.warn(
          { username: state.username },
          "Received non-protocol message on waiting connection",
        );
      }
    },

    onClose(ws: WebSocket, code: number, reason: Buffer): void {
      const state = getState(ws);

      stopPingInterval(state);
      const closeResult = connectionManager.handleClose(ws, state.username);

      if (closeResult.kind === "pair_disconnected" && state.username) {
        telemetry.record({
          event: "pair_disconnected",
          username: state.username,
          initiator: closeResult.initiator,
          closeCode: code,
          closeReason: reason.toString("utf8"),
        });
        logger.info({ username: state.username }, "Pair disconnected");
      }

      if (
        closeResult.kind === "waiting_server_closed" &&
        closeResult.server &&
        state.username
      ) {
        telemetry.record({
          event: "server_disconnect",
          username: state.username,
          installId: closeResult.server.installId,
          connectionState: "waiting",
          closeCode: code,
          closeReason: reason.toString("utf8"),
        });
      }

      if (
        closeResult.kind === "pair_disconnected" &&
        closeResult.initiator === "server" &&
        closeResult.server &&
        state.username
      ) {
        telemetry.record({
          event: "server_disconnect",
          username: state.username,
          installId: closeResult.server.installId,
          connectionState: "paired",
          closeCode: code,
          closeReason: reason.toString("utf8"),
        });
      }

      if (state.username) {
        logger.debug(
          {
            username: state.username,
            isServer: state.isServer,
            code,
            reason: reason.toString("utf8"),
          },
          "Connection closed",
        );
      } else {
        logger.debug(
          { code, reason: reason.toString("utf8") },
          "Connection closed (no username)",
        );
      }

      connectionStates.delete(ws);
    },

    onError(ws: WebSocket, error: Error): void {
      const state = getState(ws);
      logger.error({ username: state.username, error }, "WebSocket error");
    },

    onPong(ws: WebSocket): void {
      const state = getState(ws);
      handlePong(state);
    },
  };
}
