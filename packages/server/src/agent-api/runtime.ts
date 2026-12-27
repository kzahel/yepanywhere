import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import { Hono } from "hono";
import { PRINCIPAL_VARIABLE, type Principal } from "../auth/principal.js";
import {
  API_LAUNCH_VARIABLE,
  API_SIGNAL_VARIABLE,
  type ApiLaunchContext,
  type Operation,
} from "../core-api/contracts.js";
import type { ApiReadPort } from "../core-api/read-port.js";
import { CoreApi, CoreApiError } from "../core-api/service.js";
import { agentLeaseRevoked } from "./controller-protocol.js";
import { createV0Routes, v0ErrorResponse } from "../routes/v0/index.js";
import {
  agentApiReadScope,
  agentV0Response,
  readAgentV0Request,
} from "./http-forwarding.js";
import type { AgentApiHttpForward } from "./http-forward-port.js";

export type AgentApiController = {
  serverId: string;
  read: ApiReadPort;
  /**
   * The attached controller's own v0 routes, or undefined while it only
   * accepts legacy catalog reads. Absent for in-process controllers, which
   * already run this server's current routes.
   */
  forwardHttp?: () => AgentApiHttpForward | undefined;
};
const MAX_LEASES = 1024;
const LEASE_MS = 24 * 60 * 60 * 1000;
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
const independent = new Set<Operation>([
  "describe",
  "help",
  "schema",
  "targetHelp",
  "targetSchema",
  "me",
  "servers",
  "server",
  "access",
  "capabilities",
]);
type Attachment = { api: AgentApiController; abort: AbortController };
interface Entry {
  abort: AbortController;
  launchId: string;
  sessionId: () => string | null;
  principal: Principal;
  management?: true;
  peerGrantId?: string;
  expiresAt: number;
}
export interface AgentApiLease {
  launchId: string;
  environment: Record<string, string>;
  /** Only a trusted live provider owner can renew; no HTTP renewal route. */
  renew(): void;
  dispose(): void;
}
export interface AgentApiRuntime {
  readonly serverId: string;
  readonly baseUrl: string;
  readonly socketPath?: string;
  issue(input: {
    principal: Principal;
    sessionId: () => string | null;
    management?: boolean;
    peerAccess?: boolean;
    peerGrantId?: string;
  }): AgentApiLease;
  /** An old detach cannot disconnect a replacement controller. */
  attachController(controller: AgentApiController): () => void;
  revokeAll(): void;
  close(): Promise<void>;
}

/** One bounded local adapter owned by the provider runtime, not a daemon. */
export async function createAgentApiRuntime(options: {
  serverId: string;
  transport?: "unix" | "loopback";
  now?: () => number;
}): Promise<AgentApiRuntime> {
  const now = options.now ?? Date.now;
  const transport =
    options.transport ?? (process.platform === "win32" ? "loopback" : "unix");
  if (transport === "unix" && process.platform === "win32")
    throw new Error("Unix agent API transport is unavailable on Windows");
  if (!options.serverId)
    throw new Error("Agent API requires a public server identity");
  // Lifecycle removal and MAX_LEASES bound idle/expired records without timers.
  const entries = new Map<string, Entry>();
  let controller: Attachment | undefined;
  let catalogReads = 0;
  let closing = false;
  const unavailableError = () =>
    new CoreApiError(
      "controller_unavailable",
      "Catalog controller is temporarily unavailable",
      503,
    );
  const unavailable = async (): Promise<never> => {
    throw unavailableError();
  };
  // Each request's attachment, fixed when it was admitted, so a slow body or
  // a local route can never carry it onto a replacement controller.
  const admitted = new WeakMap<AbortSignal, Attachment | undefined>();
  const own = new CoreApi(options.serverId, {
    projects: unavailable,
    sessions: unavailable,
    providers: unavailable,
    managementEnabled: () => true,
  });
  /** Settle with the attachment that started a request; never a stale reply. */
  const whileAttached = async <T>(
    current: Attachment | undefined,
    requestSignal: AbortSignal | undefined,
    run: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    if (!current || current !== controller) return unavailable();
    // Leave connection headroom for own context even if a catalog stalls.
    if (catalogReads >= 16) return unavailable();
    const signal = AbortSignal.any([
      current.abort.signal,
      ...(requestSignal ? [requestSignal] : []),
    ]);
    if (signal.aborted) return unavailable();
    let rejectCancelled!: (error: Error) => void;
    const cancelled = new Promise<never>((_, reject) => {
      rejectCancelled = reject;
    });
    const onAbort = () =>
      rejectCancelled(
        new CoreApiError(
          "controller_unavailable",
          "Catalog read was cancelled or its controller detached",
          503,
        ),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    catalogReads++;
    try {
      const result = await Promise.race([run(signal), cancelled]);
      if (current !== controller || signal.aborted) return unavailable();
      return result;
    } catch (error) {
      if (current !== controller || signal.aborted) return unavailable();
      throw error;
    } finally {
      catalogReads--;
      signal.removeEventListener("abort", onAbort);
    }
  };
  const reader: { read: ApiReadPort } = {
    read: async (operation, caller, input = {}) => {
      input = agentApiReadScope(options.serverId, input);
      const peerDiscovery =
        Boolean(input.launch?.peerAccess && input.launch.peerGrantId) &&
        ["servers", "server", "access", "capabilities"].includes(operation);
      if (
        independent.has(operation) &&
        !peerDiscovery &&
        (!input.serverId || input.serverId === options.serverId)
      )
        return own.read(operation, caller, input);
      const current = input.signal ? admitted.get(input.signal) : undefined;
      return whileAttached(current, input.signal, (signal) =>
        current!.api.read(operation, caller, { ...input, signal }),
      );
    },
  };
  const app = new Hono<{
    Variables: {
      yaPrincipal: Principal;
      yaApiLaunch: ApiLaunchContext;
      yaApiSignal: AbortSignal;
    };
  }>();
  app.use("*", async (c, next) => {
    c.header("Cache-Control", "no-store");
    // Browsers are not clients of this dedicated endpoint; do not allow CORS.
    if (c.req.header("Origin"))
      return c.json(
        {
          error: {
            code: "forbidden",
            message: "Agent endpoint does not accept browser origins",
          },
        },
        403,
      );
    const authorization = c.req.header("Authorization") ?? "";
    const token = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(authorization)?.[1];
    const entry = token ? entries.get(hash(token)) : undefined;
    if (closing || !entry || now() >= entry.expiresAt)
      return c.json(
        {
          error: {
            code: "unauthorized",
            message: "Launch credential is missing, expired or revoked",
          },
        },
        401,
      );
    const hostname = new URL(c.req.url).hostname;
    if (hostname !== "127.0.0.1")
      return c.json(
        {
          error: { code: "forbidden", message: "Invalid agent endpoint host" },
        },
        403,
      );
    const signal = AbortSignal.any([c.req.raw.signal, entry.abort.signal]);
    admitted.set(signal, controller);
    c.set(API_SIGNAL_VARIABLE, signal);
    c.set(PRINCIPAL_VARIABLE, entry.principal);
    c.set(API_LAUNCH_VARIABLE, {
      id: entry.sessionId(),
      launchId: entry.launchId,
      ...(entry.management ? { management: true as const } : {}),
      ...(entry.peerGrantId
        ? { peerAccess: true as const, peerGrantId: entry.peerGrantId }
        : {}),
    });
    await next();
    return;
  });
  // An attached current controller answers all of v0 with its own routes, so
  // a worker that outlives a server upgrade never serves stale contracts.
  // Detached or legacy, the local routes serve own context and catalog reads.
  app.use("*", async (c, next) => {
    const signal = c.get(API_SIGNAL_VARIABLE);
    const current = admitted.get(signal);
    // Gate on the decoded path Hono routes, so an encoded /v0 prefix cannot
    // reach stale local routes; the forwarded raw path is validated below.
    const path = c.req.path;
    const forward =
      current && (path === "/v0" || path.startsWith("/v0/"))
        ? current.api.forwardHttp?.()
        : undefined;
    if (!forward) return await next();
    const method = c.req.method;
    if (catalogReads >= 16 || (method !== "GET" && method !== "POST")) {
      // Saturated: own context stays usable from the local routes, but no
      // body is awaited and no catalog read bypasses the current contracts.
      if (method === "POST") return v0ErrorResponse(unavailableError(), c);
      admitted.set(signal, undefined);
      return await next();
    }
    try {
      const request = await readAgentV0Request(c.req.raw);
      return agentV0Response(
        await whileAttached(current, signal, (forwardSignal) =>
          forward(request, c.get(API_LAUNCH_VARIABLE), forwardSignal),
        ),
      );
    } catch (error) {
      return v0ErrorResponse(error, c);
    }
  });
  app.route("/v0", createV0Routes(reader));
  app.all("*", (c) =>
    c.json(
      { error: { code: "not_found", message: "Unknown agent API resource" } },
      404,
    ),
  );
  const server = createAdaptorServer({ fetch: app.fetch }) as Server;
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.maxHeadersCount = 16;
  server.maxConnections = 32;
  server.keepAliveTimeout = 1000;
  let directory: string | undefined;
  let socketPath: string | undefined;
  try {
    if (transport === "unix") {
      directory = await mkdtemp(join(tmpdir(), "ya-api-"));
      await chmod(directory, 0o700);
      socketPath = join(directory, "api.sock");
      // Keep within the smallest supported Unix pathname budget, including NUL.
      if (Buffer.byteLength(socketPath) > 100)
        throw new Error("Agent API socket path is too long");
    }
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      const ready = () => {
        server.off("error", reject);
        resolve();
      };
      if (socketPath) server.listen(socketPath, ready);
      else server.listen(0, "127.0.0.1", ready);
    });
    if (socketPath) await chmod(socketPath, 0o600);
    server.unref();
  } catch (error) {
    server.closeAllConnections();
    if (server.listening)
      await new Promise<void>((resolve) => server.close(() => resolve()));
    if (directory) await rm(directory, { recursive: true, force: true });
    throw error;
  }
  const address = server.address();
  const baseUrl = socketPath
    ? "http://127.0.0.1"
    : `http://127.0.0.1:${typeof address === "object" && address ? address.port : ""}`;
  let closePromise: Promise<void> | undefined;
  return {
    serverId: options.serverId,
    baseUrl,
    socketPath,
    issue(input) {
      if (closing) throw new Error("Agent API runtime is closed");
      if (input.principal.kind !== "superuser")
        throw new Error("Restricted agent API launch is not qualified");
      if (entries.size >= MAX_LEASES)
        throw new Error("Agent API lease capacity exceeded");
      const token = randomBytes(32).toString("base64url");
      const key = hash(token);
      const entry: Entry = {
        abort: new AbortController(),
        launchId: randomUUID(),
        sessionId: input.sessionId,
        principal: input.principal,
        ...(input.management ? { management: true as const } : {}),
        ...(input.peerAccess && input.management && input.peerGrantId
          ? { peerGrantId: input.peerGrantId }
          : {}),
        expiresAt: now() + LEASE_MS,
      };
      entries.set(key, entry);
      return {
        launchId: entry.launchId,
        environment: {
          AGENT_YA_V0_URL: baseUrl,
          AGENT_YA_V0_AUTHORIZATION: `Bearer ${token}`,
          ...(socketPath ? { AGENT_YA_V0_SOCKET: socketPath } : {}),
        },
        renew() {
          if (entries.get(key) === entry) entry.expiresAt = now() + LEASE_MS;
        },
        dispose() {
          entry.abort.abort(agentLeaseRevoked());
          entries.delete(key);
        },
      };
    },
    attachController(next) {
      if (closing || next.serverId !== options.serverId)
        throw new Error("Agent API controller identity mismatch");
      const previous = controller;
      const attachment = { api: next, abort: new AbortController() };
      controller = attachment;
      previous?.abort.abort();
      return () => {
        if (controller === attachment) {
          controller = undefined;
          attachment.abort.abort();
        }
      };
    },
    revokeAll() {
      for (const entry of entries.values())
        entry.abort.abort(agentLeaseRevoked());
      entries.clear();
    },
    close() {
      closePromise ??= (async () => {
        closing = true;
        for (const entry of entries.values())
          entry.abort.abort(agentLeaseRevoked());
        entries.clear();
        controller?.abort.abort();
        controller = undefined;
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        if (directory) await rm(directory, { recursive: true, force: true });
      })();
      return closePromise;
    },
  };
}
