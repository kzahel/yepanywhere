import { request as httpRequest } from "node:http";
import { afterEach, expect, it } from "vitest";
import { SUPERUSER } from "../../src/auth/principal.js";
import { AgentApiControllerService } from "../../src/agent-api/controller-service.js";
import {
  createAgentApiRuntime,
  type AgentApiController,
} from "../../src/agent-api/runtime.js";
import type { PeerOutboundStore } from "../../src/peer-api/outbound-store.js";
import { PeerApiRouter } from "../../src/peer-api/router.js";
import {
  CoreApi,
  CoreApiError,
  type ApiReadPort,
} from "../../src/core-api/service.js";
import { MessageQueue } from "../../src/sdk/messageQueue.js";
import { startAgentSelfSession } from "../../src/sdk/providers/agent-self.js";
import { ProviderSessionOwner } from "../../src/sdk/providers/provider-session-owner.js";
import { apiCommand } from "../support/api-command-request.js";
import { createControllableIterator } from "../process.test-support.js";

// Real worker owner, launch runtime and controller service; only the worker
// socket between owner and controller is replaced by direct message delivery.
const GRANT = "87b28c33-f5d7-449a-b698-4f3df72f79ae";
type Reply = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
  json: () => ReturnType<typeof JSON.parse>;
};
let env: Record<string, string>;
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

function send(
  path: string,
  options: {
    method?: string;
    headers?: Record<string, string>;
    authorization?: string | null;
  } = {},
) {
  let req!: ReturnType<typeof httpRequest>;
  const response = new Promise<Reply>((resolve, reject) => {
    req = httpRequest(
      new URL(path, env.AGENT_YA_V0_URL),
      {
        socketPath: env.AGENT_YA_V0_SOCKET,
        method: options.method ?? "GET",
        headers: {
          ...(options.authorization === null
            ? {}
            : {
                Authorization:
                  options.authorization ?? env.AGENT_YA_V0_AUTHORIZATION,
              }),
          ...options.headers,
        },
      },
      (reply) => {
        let body = "";
        reply.setEncoding("utf8");
        reply.on("data", (chunk) => {
          body += chunk;
        });
        reply.on("end", () =>
          resolve({
            status: reply.statusCode!,
            headers: reply.headers,
            body,
            json: () => JSON.parse(body),
          }),
        );
      },
    );
    req.on("error", reject);
    req.setTimeout(5000, () => req.destroy(new Error("Fixture timed out")));
  });
  return { req, response };
}

function call(
  path: string,
  options: Parameters<typeof send>[1] & { body?: string } = {},
) {
  const { req, response } = send(path, options);
  req.end(options.body);
  return response;
}

/** A POST whose body stops after its first bytes until `end` is called. */
function slowPost(path: string) {
  const { req, response } = send(path, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": "slow-post-1",
    },
  });
  req.flushHeaders();
  req.write('{"type":"prompt",');
  return {
    response,
    end: () => req.end('"text":"late"}'),
    abandon: () => req.destroy(),
  };
}

async function startOwner() {
  const native = createControllableIterator();
  const owner = new ProviderSessionOwner({
    runtimeId: "forwarding-owner",
    peerGrantId: GRANT,
  });
  await owner.start(async (hooks) => ({
    session: await startAgentSelfSession(
      "claude",
      {
        cwd: ".",
        agentSelf: false,
        agentApi: {
          serverId: "A",
          management: true,
          peerAccess: true,
          peerGrantId: GRANT,
        },
        onAgentApiRead: hooks.onAgentApiRead,
        onAgentApiHttp: hooks.onAgentApiHttp,
        resumeSessionId: "owner-session",
      },
      async (options) => {
        env = options.agentApiEnvironment!;
        return {
          queue: new MessageQueue(),
          iterator: native.iterator,
          abort: () => native.finish(),
        };
      },
    ),
  }));
  cleanup.push(async () => {
    native.finish();
    await owner.shutdown("test complete");
  });
  return owner;
}

/**
 * A controller standing in for an upgraded server: its read port answers with
 * contracts the worker's startup-time routes and schemas do not know.
 */
function attachController(
  owner: ProviderSessionOwner,
  id: string,
  options: {
    marker: string;
    agentApiHttp?: boolean;
    peerAccess?: boolean;
    peerGrantId?: string;
    /** The grant the server names when it attaches, if not the launch's. */
    attachedGrantId?: string;
    read?: ApiReadPort;
  },
) {
  const seen: string[] = [];
  const core = new CoreApi("A", {
    projects: async () => ({ items: [] }),
    sessions: async () => ({ items: [] }),
    providers: async () => [],
    serverMetadata: () => ({ label: options.marker }),
  });
  const read: ApiReadPort = async (operation, caller, input = {}) => {
    const custom = await options.read?.(operation, caller, input);
    if (custom !== undefined) return custom;
    if (input.unknownRoute && input.http?.path === "/v0/servers/A/routers")
      return { items: [{ id: "router-1" }], defaultRouterId: "router-1" };
    if (operation === "schema")
      return {
        ...((await core.read(operation, caller, input)) as object),
        [options.marker]: true,
      };
    if (operation === "help")
      return `${options.marker} help\n${String(await core.read(operation, caller, input))}`;
    if (operation === "selection")
      return {
        defaultRouterId: "router-1",
        routers: [{ id: "router-1", label: "Router one" }],
        pools: [
          { id: "pool", routerId: "router-1", routerLabel: "Router one" },
        ],
      };
    return core.read(operation, caller, input);
  };
  const service = new AgentApiControllerService(
    () => ({
      agentApi: {
        serverId: "A",
        peerAccess: options.peerAccess ?? true,
        peerGrantId: options.peerGrantId ?? GRANT,
      },
      onAgentApiRead: read,
    }),
    (reply) => void owner.handleControllerRequest(id, reply).catch(() => {}),
  );
  owner.attach(
    id,
    id,
    (message) => {
      const value = message as Record<string, unknown>;
      if (value.type === "agentApiRead" || value.type === "agentApiHttp") {
        seen.push(value.type);
        void service.serve(value);
      } else if (value.type === "agentApiCancel") {
        seen.push(`cancel:${value.authorityRevoked}`);
        service.cancel(value);
      }
    },
    {
      agentApiAllowed: true,
      agentApiHttp: options.agentApiHttp ?? true,
      agentApiPeersAllowed: true,
      agentApiPeerGrantId: options.attachedGrantId ?? GRANT,
    },
  );
  return { seen };
}

it("serves the attached controller's current v0 contracts across detach, reattach and legacy fallback", async () => {
  if (process.platform === "win32") return; // Unix adapter fixture.
  const owner = await startOwner();
  const first = attachController(owner, "first", { marker: "upgradedOne" });
  expect((await call("/v0/schema")).json().upgradedOne).toBe(true);
  expect((await call("/v0/help")).body).toMatch(/^upgradedOne help/);
  // Fields a startup-time Zod response schema would strip arrive unchanged.
  expect(
    (await call("/v0/servers/self/selection?provider=claude")).json(),
  ).toEqual({
    defaultRouterId: "router-1",
    routers: [{ id: "router-1", label: "Router one" }],
    pools: [{ id: "pool", routerId: "router-1", routerLabel: "Router one" }],
  });
  // A route the worker's operation table has never seen reaches the server.
  expect((await call("/v0/servers/A/routers")).json().defaultRouterId).toBe(
    "router-1",
  );
  const me = (await call("/v0/me")).json();
  expect(me.server.label).toBe("upgradedOne");
  expect(me.session).toMatchObject({
    id: "owner-session",
    management: true,
    peerAccess: true,
    peerGrantId: GRANT,
  });
  expect(new Set(first.seen)).toEqual(new Set(["agentApiHttp"]));

  owner.detach("first");
  const detachedMe = (await call("/v0/me")).json();
  expect(detachedMe.session.id).toBe("owner-session");
  expect(detachedMe.server.label).toBeUndefined();
  const unavailable = await call("/v0/servers/A/projects");
  expect(unavailable.status).toBe(503);
  expect(unavailable.json().error.code).toBe("controller_unavailable");
  expect(unavailable.headers.connection).toBe("close");

  attachController(owner, "second", { marker: "upgradedTwo" });
  expect((await call("/v0/schema")).json().upgradedTwo).toBe(true);
  expect((await call("/v0/me")).json().server.label).toBe("upgradedTwo");

  // An older server never advertised agentApiHttp: legacy reads still work.
  owner.detach("second");
  const legacy = attachController(owner, "legacy", {
    marker: "legacy",
    agentApiHttp: false,
  });
  expect((await call("/v0/schema")).json().legacy).toBeUndefined();
  expect((await call("/v0/servers/A/projects")).json().items).toEqual([]);
  // The legacy channel re-validates replies against startup-time schemas.
  expect((await call("/v0/servers/A/routers")).status).not.toBe(200);
  expect(legacy.seen).toEqual(["agentApiRead", "agentApiRead"]);
});

it("stops offering the API to a controller whose grant retired its lease", async () => {
  if (process.platform === "win32") return; // Unix adapter fixture.
  const owner = await startOwner();
  attachController(owner, "same", { marker: "same" });
  expect(owner.readyMetadata().capabilities.agentApi).toBe(true);
  owner.detach("same");
  attachController(owner, "other", {
    marker: "other",
    attachedGrantId: "0d9b0d51-2a10-4a55-9d63-3d1f2b8f6f10",
  });
  expect(owner.readyMetadata().capabilities.agentApi).toBe(false);
  await expect(call("/v0/me")).rejects.toThrow();
});

it("keeps adapter authentication, bounds, launch authority and revocation over forwarded HTTP", async () => {
  if (process.platform === "win32") return; // Unix adapter fixture.
  const owner = await startOwner();
  let enter!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  let blockedSignal: AbortSignal | undefined;
  const launches: unknown[] = [];
  const restricted = attachController(owner, "restricted", {
    marker: "restricted",
    peerAccess: false,
    read: async (_operation, _caller, input = {}) => {
      launches.push(input.launch);
      if (input.serverId === "B") return { items: [{ id: "peer-project" }] };
      return undefined;
    },
  });
  for (const [options, status] of [
    [{ authorization: null }, 401],
    [{ headers: { Origin: "https://example.com" } }, 403],
    [{ headers: { Host: "evil.invalid" } }, 403],
  ] as const)
    expect((await call("/v0/schema", options)).status).toBe(status);
  const malformed = await call("/v0/servers/A/%zz");
  expect(malformed.status).toBe(400);
  const oversizedDeclared = send("/v0/servers/A/sessions/s/inputs", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Content-Length": String(300 * 1024),
    },
  });
  oversizedDeclared.req.flushHeaders();
  const oversized = await oversizedDeclared.response;
  oversizedDeclared.req.destroy();
  expect(oversized.status).toBe(400);
  expect(oversized.headers.connection).toBe("close");
  expect(oversized.json().error.message).toContain("256 KiB");
  // An uploading client may see EPIPE/ECONNRESET when the server closes early,
  // but must never leak an uncaught socket error when the runtime shuts down.
  const oversizedUpload = await call("/v0/servers/A/sessions/s/inputs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text: "x".repeat(300 * 1024) }),
  }).then(
    (reply) => reply.status,
    (error: NodeJS.ErrnoException) => error.code,
  );
  expect([400, "EPIPE", "ECONNRESET"]).toContain(oversizedUpload);
  expect(restricted.seen).toEqual([]);
  // The server re-validates peer authority the worker stamped.
  expect((await call("/v0/servers/B/projects")).status).toBe(404);
  expect((await call("/v0/me")).json().session).not.toHaveProperty(
    "peerAccess",
  );
  expect(launches.at(-1)).toEqual({
    id: "owner-session",
    launchId: expect.any(String),
    management: true,
  });
  owner.detach("restricted");

  const peer = attachController(owner, "peer", {
    marker: "peer",
    read: async (operation, _caller, input = {}) => {
      if (input.serverId === "B") return { items: [{ id: "peer-project" }] };
      if (operation === "createInput")
        return {
          id: "receipt-1",
          requestId: input.http?.key,
          kind: "input",
          projectId: "p",
          sessionId: input.sessionId,
          creator: {
            serverId: "A",
            sessionId: input.launch?.id ?? null,
            launchId: input.launch?.launchId ?? null,
            principal: { kind: "superuser" },
          },
          destinationServerId: "A",
          body: input.http?.body,
        };
      if (operation === "projects" && input.query?.label === "huge")
        return { items: [{ id: "x".repeat(3 * 1024 * 1024) }] };
      if (input.sessionId === "blocked") {
        blockedSignal = input.signal;
        enter();
        return await new Promise(() => {});
      }
      return undefined;
    },
  });
  expect((await call("/v0/servers/B/projects")).json().items[0].id).toBe(
    "peer-project",
  );
  const command = apiCommand({
    requestId: "forwarded-input-1",
    type: "prompt",
    text: "café",
  });
  const posted = await call("/v0/servers/A/sessions/s1/inputs", {
    method: "POST",
    headers: command.headers,
    body: command.body,
  });
  expect(posted.status).toBe(202);
  expect(posted.headers["cache-control"]).toBe("no-store");
  expect(posted.json()).toMatchObject({
    requestId: "forwarded-input-1",
    creator: { sessionId: "owner-session" },
    body: command.body,
  });
  expect(
    JSON.parse(
      Buffer.from(
        String(posted.headers["x-ya-receipt"]),
        "base64url",
      ).toString(),
    ),
  ).toMatchObject({ id: "receipt-1", requestId: "forwarded-input-1" });
  const huge = await call("/v0/servers/A/projects?label=huge");
  expect(huge.status).toBe(400);
  expect(huge.json().error.message).toContain("transport limit");

  const pending = call("/v0/servers/A/sessions/blocked").then(
    (reply) => reply.status,
    () => 0,
  );
  await entered;
  owner.handleSupervisorMessage({ type: "revokeAgentApi" });
  expect([0, 503]).toContain(await pending);
  expect(peer.seen).toContain("cancel:true");
  expect(blockedSignal?.aborted).toBe(true);
  expect(blockedSignal?.reason).toBeInstanceOf(CoreApiError);
  expect(blockedSignal?.reason).toMatchObject({ code: "forbidden" });
  expect([0, 401]).toContain(
    await call("/v0/me").then(
      (reply) => reply.status,
      () => 0,
    ),
  );
});

it("binds each request to its admitting attachment and refuses saturated commands", async () => {
  const runtime = await createAgentApiRuntime({
    serverId: "A",
    transport: "loopback",
  });
  cleanup.push(() => runtime.close());
  let onAdmitted: (() => void) | undefined;
  const lease = runtime.issue({
    principal: SUPERUSER,
    sessionId: () => {
      onAdmitted?.();
      return "s";
    },
  });
  env = lease.environment;
  const calls: string[] = [];
  let forwarded = 0;
  let saturate!: () => void;
  const saturated = new Promise<void>((resolve) => {
    saturate = resolve;
  });
  const controller = (
    name: string,
    mode: "block" | "answer" | "legacy",
  ): AgentApiController => ({
    serverId: "A",
    read: async (operation) => {
      calls.push(`${name} read ${operation}`);
      return { items: [] };
    },
    ...(mode === "legacy"
      ? {}
      : {
          forwardHttp: () => async (request, _launch, signal) => {
            calls.push(`${name} ${request.method} ${request.path}`);
            if (mode === "answer")
              return { status: 200, headers: {}, body: "{}" };
            if (++forwarded === 16) saturate();
            return await new Promise<never>((_, reject) =>
              signal.addEventListener("abort", () => reject(signal.reason)),
            );
          },
        }),
  });
  const admittedOnce = () =>
    new Promise<void>((resolve) => {
      onAdmitted = () => {
        onAdmitted = undefined;
        resolve();
      };
    });

  runtime.attachController(controller("first", "block"));
  const blocked = Array.from({ length: 16 }, () =>
    call("/v0/servers/A/projects").then((reply) => reply.status),
  );
  await saturated;
  // At capacity a command is refused before its body is awaited.
  const saturatedPost = slowPost("/v0/servers/A/sessions/s/inputs");
  const refused = await saturatedPost.response;
  saturatedPost.abandon();
  expect(refused.status).toBe(503);
  expect(refused.headers.connection).toBe("close");
  expect((await call("/v0/me")).json().session.id).toBe("s");
  expect((await call("/v0/servers/A/sessions/s")).status).toBe(503);
  expect(calls.filter((entry) => !entry.startsWith("first GET"))).toEqual([]);

  runtime.attachController(controller("second", "answer"));
  expect(await Promise.all(blocked)).toEqual(Array(16).fill(503));
  // A forwarded body still arriving at handoff never reaches either side.
  let admitted = admittedOnce();
  const crossing = slowPost("/v0/servers/A/sessions/s/inputs");
  await admitted;
  runtime.attachController(controller("third", "answer"));
  crossing.end();
  expect((await crossing.response).status).toBe(503);
  // Nor does a legacy local command admitted under the previous controller.
  runtime.attachController(controller("legacy", "legacy"));
  admitted = admittedOnce();
  const legacyCrossing = slowPost("/v0/servers/A/sessions/s/inputs");
  await admitted;
  runtime.attachController(controller("replacement", "legacy"));
  legacyCrossing.end();
  expect((await legacyCrossing.response).status).toBe(503);
  expect(calls.filter((entry) => !entry.startsWith("first GET"))).toEqual([]);
});

it("forwards exact paths, content types and end-to-end headers through real peer routing", async () => {
  if (process.platform === "win32") return; // Unix adapter fixture.
  const owner = await startOwner();
  const peerCalls: unknown[] = [];
  const router = new PeerApiRouter(
    new CoreApi("A", {
      projects: async () => ({ items: [] }),
      sessions: async () => ({ items: [] }),
      providers: async () => [],
    }),
    {} as PeerOutboundStore,
    [
      {
        serverId: "B",
        operations: ["projects"],
        allowAgentSessions: true,
        transport: {
          serverId: "B",
          async request(_operation, input) {
            peerCalls.push(input.http);
            return {
              status: 200,
              headers: {
                "content-type": "application/json",
                connection: "X-Hop-Secret, close",
                "x-hop-secret": "peer",
                "x-peer-revision": "2",
              },
              body: '{"items":[{"id":"peer-project"}]}',
            };
          },
        },
      },
    ],
    (id) => id,
    () => ({ enabled: true, grantId: GRANT }),
  );
  const received: unknown[] = [];
  const read: ApiReadPort = async (operation, caller, input = {}) => {
    if (input.serverId === "B") return router.read(operation, caller, input);
    if (operation === "createInput") {
      received.push(input.http);
      return {
        status: 202,
        headers: {
          "content-type": "application/json",
          connection: "X-Hop-Secret, close",
          "x-hop-secret": "local",
        },
        body: "{}",
      };
    }
    return undefined;
  };
  attachController(owner, "current", { marker: "current", read });
  const encoded = await call("/%76%30/schema");
  expect(encoded.status).toBe(400);
  expect(encoded.json().error.code).toBe("invalid_request");
  const posted = await call("/v0/servers/A/sessions/s1/inputs", {
    method: "POST",
    headers: { "Idempotency-Key": "untyped-input-1" },
    body: '{"type":"prompt","text":"caf\u00e9"}',
  });
  expect(posted.status).toBe(202);
  expect(posted.headers.connection).toBe("close");
  expect(posted.headers).not.toHaveProperty("x-hop-secret");
  expect(received).toEqual([
    {
      method: "POST",
      path: "/v0/servers/A/sessions/s1/inputs",
      body: '{"type":"prompt","text":"caf\u00e9"}',
      key: "untyped-input-1",
    },
  ]);
  const peer = await call("/v0/servers/B/projects");
  expect(peer.json().items[0].id).toBe("peer-project");
  expect(peer.headers["x-peer-revision"]).toBe("2");
  expect(peer.headers).not.toHaveProperty("x-hop-secret");
  expect(peerCalls).toHaveLength(1);
  owner.detach("current");

  // The server no longer holds this launch's peer grant generation.
  attachController(owner, "rotated", {
    marker: "rotated",
    peerGrantId: "a0f91728-4f90-40b5-a14e-cee011990459",
    read,
  });
  expect((await call("/v0/servers/B/projects")).status).toBe(404);
  expect(peerCalls).toHaveLength(1);
});
