/**
 * ACP Client wrapper for Agent Client Protocol connections.
 *
 * Provides a reusable client for spawning and communicating with ACP agents
 * (Gemini, Codex, OpenCode, etc.) over JSON-RPC/stdio.
 *
 * Gemini uses a hybrid model where it executes its own tools internally,
 * but asks for permission on sensitive operations (file writes, shell commands).
 * This client handles those permission requests via a callback mechanism.
 */

import type { ChildProcess } from "node:child_process";
import { spawnCliProcess } from "../../../utils/cliProcessLaunch.js";
import { Readable, Writable } from "node:stream";
import {
  client,
  type ClientCapabilities,
  type ClientConnection,
  RequestError,
  type InitializeResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  ndJsonStream,
} from "@agentclientprotocol/sdk/unstable";
import { getLogger } from "../../../logging/logger.js";
import { stripYaControlPlaneCredentials } from "../env-filter.js";
import {
  processTreeSpawnOptions,
  signalProcessTree,
} from "../../../utils/processTree.js";

class ACPConnectionClosedError extends Error {
  constructor() {
    super("ACP connection closed");
  }
}

/** Only our own closed-transport rejection is normal during requested abort. */
export function isRequestedACPClosure(
  error: unknown,
  signal: AbortSignal,
): boolean {
  return signal.aborted && error instanceof ACPConnectionClosedError;
}

/** The ACP SDK can reject with a JSON-RPC error object rather than Error. */
export function acpErrorMessage(error: unknown): string {
  if (
    error &&
    typeof error === "object" &&
    "message" in error &&
    typeof error.message === "string"
  )
    return error.message;
  return String(error);
}

/**
 * Configuration for spawning an ACP agent.
 */
export interface ACPClientConfig {
  /** Agent executable to spawn. */
  command: string;
  /** Arguments that select the agent’s stdio mode. */
  args?: string[];
  /** Working directory for the agent process */
  cwd: string;
  /** Additional environment variables */
  env?: Record<string, string>;
  /**
   * Env var names to strip from the inherited environment before spawning.
   * Applied after the `process.env` + `env` merge, so it can remove ambiently
   * inherited keys that an overlay alone cannot delete. Used to keep a vendor's
   * API key from leaking into a CLI that would honor it (see grok-acp).
   */
  excludeEnv?: string[];
}

/**
 * Callback for session update notifications from the agent.
 */
export type SessionUpdateCallback = (update: SessionNotification) => void;

/**
 * Callback for permission requests from the agent.
 * The callback should surface the request to UI and wait for user response.
 * Returns a promise that resolves with the user's decision.
 */
export type PermissionRequestCallback = (
  request: RequestPermissionRequest,
) => Promise<RequestPermissionResponse>;

/**
 * Callback for provider-specific ACP extension requests.
 *
 * YA strips the leading `_` from JSON-RPC extension methods before
 * invoking this callback, so `_x.ai/ask_user_question` arrives as
 * `x.ai/ask_user_question`.
 */
export type ExtensionMethodCallback = (
  method: string,
  params: Record<string, unknown>,
) => Promise<Record<string, unknown>>;

/**
 * ACP Client - manages connection to an ACP-compatible agent.
 *
 * Usage:
 * ```typescript
 * const client = new ACPClient();
 * await client.connect({ command: 'grok', args: ['agent', 'stdio'], cwd: '/path' });
 * const init = await client.initialize();
 * const sessionId = await client.newSession('/path');
 * const result = await client.prompt(sessionId, 'Hello!');
 * client.close();
 * ```
 */
export class ACPClient {
  private process: ChildProcess | null = null;
  private connection: ClientConnection | null = null;
  private log = getLogger();
  private disposed = false;
  private processExit: Promise<void> = Promise.resolve();
  private processClosed = true;
  private resolveClosed!: () => void;
  /** Conversation teardown, independently of actual OS child exit. */
  readonly closed = new Promise<void>((resolve) => {
    this.resolveClosed = resolve;
  });

  /** OS PID of the spawned ACP agent child process */
  get pid(): number | undefined {
    return this.process?.pid;
  }

  get isProcessAlive(): boolean {
    // A launcher can exit before its agent child closes the inherited pipes.
    return !!this.process?.pid && !this.processClosed;
  }
  private onSessionUpdate: SessionUpdateCallback | null = null;
  private onPermissionRequest: PermissionRequestCallback | null = null;
  private onExtensionMethod: ExtensionMethodCallback | null = null;

  /**
   * Set callback for session update notifications.
   * Must be called before connect() to receive all updates.
   */
  setSessionUpdateCallback(callback: SessionUpdateCallback): void {
    this.onSessionUpdate = callback;
  }

  /**
   * Set callback for permission requests.
   * The callback should surface the request to UI and wait for user response.
   * Must be called before sending prompts to receive permission requests.
   */
  setPermissionRequestCallback(callback: PermissionRequestCallback): void {
    this.log.debug("Permission request callback registered");
    this.onPermissionRequest = callback;
  }

  /**
   * Set the provider-specific ACP extension request handler.
   * Must be called before connect() so the client handler includes extMethod.
   */
  setExtensionMethodCallback(callback: ExtensionMethodCallback): void {
    this.log.debug("ACP extension method callback registered");
    this.onExtensionMethod = callback;
  }

  /**
   * Connect to an ACP agent by spawning it as a subprocess.
   */
  async connect(config: ACPClientConfig): Promise<void> {
    if (this.disposed || this.process) {
      throw new Error("ACP client is closed or already owns a process");
    }
    this.log.debug(
      { command: config.command, args: config.args },
      "Spawning ACP agent",
    );

    const childEnv = stripYaControlPlaneCredentials({
      ...process.env,
      ...config.env,
    });
    for (const key of config.excludeEnv ?? []) {
      delete childEnv[key];
    }

    this.process = spawnCliProcess(config.command, config.args ?? [], {
      cwd: config.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: childEnv,
      ...processTreeSpawnOptions,
    });
    this.processClosed = false;
    this.processExit = new Promise<void>((resolve) => {
      this.process!.once("close", () => {
        this.processClosed = true;
        resolve();
      });
    });

    this.process.stderr?.on("data", (data: Buffer) => {
      const stderr = data.toString().trim();
      if (stderr) {
        this.log.debug({ stderr }, "ACP agent stderr");
      }
    });

    this.process.on("error", (err) => {
      this.log.error({ err }, "ACP agent process error");
      this.close();
    });

    this.process.on("exit", (code, signal) => {
      this.log.debug({ code, signal }, "ACP agent process exited");
      this.close();
    });

    if (!this.process.stdin || !this.process.stdout) {
      throw new Error("Failed to get stdin/stdout from spawned ACP process");
    }
    this.process.stdin.on("error", () => {
      void this.close();
    });

    // Create the NDJSON stream for ACP protocol
    const stream = ndJsonStream(
      Writable.toWeb(this.process.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(this.process.stdout) as ReadableStream<Uint8Array>,
    );

    const app = client()
      .onNotification("session/update", ({ params }) => {
        this.onSessionUpdate?.(params);
      })
      .onRequest(
        "session/request_permission",
        ({ params }) =>
          this.onPermissionRequest?.(params) ?? {
            outcome: { outcome: "cancelled" },
          },
      );
    const extension = this.onExtensionMethod;
    if (extension) {
      app.onRequest("*", ({ method, params }) => {
        if (!method.startsWith("_")) throw RequestError.methodNotFound(method);
        if (!params || typeof params !== "object" || Array.isArray(params))
          throw RequestError.invalidParams();
        return extension(method.slice(1), params as Record<string, unknown>);
      });
    }
    this.connection = app.connect(stream);
    void this.connection.closed.then(() => this.close());
  }

  /**
   * Initialize the ACP connection.
   * Must be called after connect() and before newSession().
   */
  async initialize(
    capabilities: ClientCapabilities = {},
  ): Promise<InitializeResponse> {
    if (!this.connection) {
      throw new Error("ACPClient not connected. Call connect() first.");
    }

    this.log.debug({ capabilities }, "Initializing ACP connection");

    const result = await this.connection.agent.request<"initialize">(
      "initialize",
      {
        protocolVersion: 1,
        clientInfo: {
          name: "yepanywhere",
          version: "1.0.0",
        },
        clientCapabilities: capabilities,
      },
    );

    this.log.debug({ result }, "ACP initialization complete");
    return result;
  }

  /**
   * Create a new session with the agent.
   * Returns the session ID.
   */
  async newSession(cwd: string): Promise<string> {
    if (!this.connection) {
      throw new Error("ACPClient not connected. Call connect() first.");
    }

    this.log.debug({ cwd }, "Creating new ACP session");

    const result = await this.connection.agent.request("session/new", {
      cwd,
      mcpServers: [],
    });

    this.log.debug({ sessionId: result.sessionId }, "ACP session created");
    return result.sessionId;
  }

  /**
   * Load an existing session by ID, the stable ACP continuation method. Agents
   * advertise it as `agentCapabilities.loadSession`; check that before calling.
   *
   * `meta` rides along as the request's `_meta`, which ACP reserves for
   * agent-specific extensions. It stays provider-neutral here: the caller
   * decides which keys its agent understands.
   */
  async loadSession(
    sessionId: string,
    cwd: string,
    meta?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.connection) {
      throw new Error("ACPClient not connected. Call connect() first.");
    }

    this.log.debug({ sessionId, cwd, meta }, "Loading existing ACP session");

    await this.connection.agent.request("session/load", {
      sessionId,
      cwd,
      mcpServers: [],
      ...(meta ? { _meta: meta } : {}),
    });
  }

  /**
   * Resume an existing session by ID.
   * Uses the unstable session/resume method which may be supported even when
   * session/load is not.
   */
  async resumeSession(sessionId: string, cwd: string): Promise<string> {
    if (!this.connection) {
      throw new Error("ACPClient not connected. Call connect() first.");
    }

    this.log.debug({ sessionId, cwd }, "Resuming existing ACP session");

    const result = await this.connection.agent.request("session/resume", {
      sessionId,
      cwd,
      mcpServers: [],
    });

    this.log.debug({ result }, "ACP session resumed");
    return sessionId;
  }

  /**
   * Send a prompt to the agent and get a response.
   *
   * Note: In Phase 1, this is a simple request/response pattern.
   * Session updates are delivered via the callback set with setSessionUpdateCallback().
   * Phase 2+ will add streaming support.
   */
  async prompt(sessionId: string, text: string): Promise<unknown> {
    if (!this.connection) {
      throw new Error("ACPClient not connected. Call connect() first.");
    }

    this.log.debug(
      { sessionId, textLength: text.length },
      "Sending ACP prompt",
    );

    const result = await this.connection.agent.request("session/prompt", {
      sessionId,
      prompt: [{ type: "text", text }],
    });

    this.log.debug({ result }, "ACP prompt complete");
    return result;
  }

  /**
   * Send a provider-specific ACP extension request to the agent.
   * ACP extension names carry a leading underscore on the wire.
   */
  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (!this.connection) {
      throw new Error("ACPClient not connected. Call connect() first.");
    }
    this.log.debug({ method }, "Sending ACP extension method");
    return this.connection.agent.request<Record<string, unknown>>(
      `_${method}`,
      params,
    );
  }

  /**
   * Check if the client is connected.
   */
  get isConnected(): boolean {
    return this.connection !== null && !this.disposed && this.isProcessAlive;
  }

  /**
   * Close the connection and kill the agent process.
   */
  close(): Promise<void> {
    if (this.disposed) return this.processExit;
    this.disposed = true;
    this.connection?.close(new ACPConnectionClosedError());
    if (this.isProcessAlive) {
      this.log.debug("Closing ACP client");
      const child = this.process!;
      signalProcessTree(child, "SIGTERM");
      // Native launchers may respawn or leave a worker holding stdio/model
      // connections. Bound shutdown of the owned tree, not only its leader.
      const escalation = setTimeout(
        () => signalProcessTree(child, "SIGKILL"),
        2_000,
      );
      escalation.unref();
      void this.processExit.then(() => clearTimeout(escalation));
    }
    // Keep the actual handle/PID until exit can be observed by the owner.
    this.connection = null;
    this.onSessionUpdate = null;
    this.onPermissionRequest = null;
    this.onExtensionMethod = null;
    this.resolveClosed();
    return this.processExit;
  }
}
