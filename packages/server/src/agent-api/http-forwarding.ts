import { Hono } from "hono";
import { PRINCIPAL_VARIABLE, SUPERUSER } from "../auth/principal.js";
import {
  API_LAUNCH_VARIABLE,
  API_SIGNAL_VARIABLE,
  type ApiLaunchContext,
} from "../core-api/contracts.js";
import { CoreApiError } from "../core-api/errors.js";
import {
  assertAgentV0Path,
  httpRequestSchema,
  type ApiHttpReply,
  type ApiHttpRequest,
} from "../core-api/http-contracts.js";
import type { ApiPrincipal } from "../core-api/peer-policy.js";
import type { ApiReadPort } from "../core-api/read-port.js";
import {
  createV0Routes,
  V0_BODY_LIMIT,
  v0BodyTooLarge,
} from "../routes/v0/index.js";

/**
 * Sends one authenticated launch request to the attached controller, which
 * answers through its own current v0 routes. The launch is stamped by the
 * adapter, never read from the request.
 */
export type AgentApiHttpForward = (
  request: ApiHttpRequest,
  launch: ApiLaunchContext,
  signal: AbortSignal,
) => Promise<ApiHttpReply>;

type ReadInput = NonNullable<Parameters<ApiReadPort>[2]>;

/** A launch addresses its own profile; only a peer lease may name another. */
export function agentApiReadScope(serverId: string, input: ReadInput) {
  if (input.serverId === "self") input = { ...input, serverId };
  const peerLease = Boolean(
    input.launch?.peerAccess && input.launch.peerGrantId,
  );
  if (!peerLease && input.serverId !== undefined && input.serverId !== serverId)
    throw new CoreApiError(
      "server_not_found",
      "Server is not configured here",
      404,
    );
  return input;
}

// Hop-by-hop and adapter-owned headers; the adapter sets Cache-Control itself.
const LOCAL_HEADERS = new Set([
  "cache-control",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "set-cookie",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Pass new response headers through, bounded. Fields a `Connection` header
 * names are hop-by-hop too (RFC 9110 §7.6.1); only its `close` survives.
 */
function forwardedReplyHeaders(entries: [string, string][]) {
  const connection = new Set(
    entries
      .filter(([name]) => name.toLowerCase() === "connection")
      .flatMap(([, value]) => value.split(","))
      .map((token) => token.trim().toLowerCase()),
  );
  const headers: Record<string, string> = {};
  if (connection.has("close")) headers.connection = "close";
  let count = 0;
  for (const [rawName, value] of entries) {
    const name = rawName.toLowerCase();
    if (
      count >= 32 ||
      !/^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/.test(name) ||
      value.length > 8192 ||
      /[\r\n\0]/.test(value) ||
      LOCAL_HEADERS.has(name) ||
      name === "connection" ||
      connection.has(name)
    )
      continue;
    headers[name] = value;
    count++;
  }
  return headers;
}

async function readBoundedText(request: Request): Promise<string> {
  if (Number(request.headers.get("Content-Length") ?? 0) > V0_BODY_LIMIT)
    throw v0BodyTooLarge();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > V0_BODY_LIMIT) {
      await reader.cancel().catch(() => {});
      throw v0BodyTooLarge();
    }
    chunks.push(value);
  }
  // Same lossy UTF-8 decoding as the v0 routes' own text body read.
  return new TextDecoder().decode(Buffer.concat(chunks));
}

/** Project a received launch request onto the opaque contract the routes accept. */
export async function readAgentV0Request(
  request: Request,
): Promise<ApiHttpRequest> {
  const url = new URL(request.url);
  const path = `${url.pathname}${url.search}`;
  assertAgentV0Path(path);
  const body =
    request.method === "POST" ? await readBoundedText(request) : undefined;
  const contentType = request.headers.get("Content-Type");
  const key = request.headers.get("Idempotency-Key");
  const parsed = httpRequestSchema.safeParse({
    method: request.method,
    ...(contentType ? { contentType } : {}),
    path,
    ...(body !== undefined ? { body } : {}),
    ...(key ? { key } : {}),
  });
  if (!parsed.success)
    throw new CoreApiError(
      "invalid_request",
      "Invalid API request parameters",
      400,
    );
  return parsed.data;
}

export function agentV0Response(reply: ApiHttpReply) {
  if (reply.status < 200) throw new Error("Invalid catalog response");
  return new Response(
    [204, 205, 304].includes(reply.status) ? null : reply.body,
    {
      status: reply.status,
      headers: {
        ...forwardedReplyHeaders(Object.entries(reply.headers)),
        "Cache-Control": "no-store",
      },
    },
  );
}

/**
 * Controller side: run a launch's opaque request through this server's own
 * current v0 routes, as the trusted launch the worker stamped.
 */
export function createAgentApiHttpExecutor(
  serverId: string,
  read: ApiReadPort,
): AgentApiHttpForward {
  const app = new Hono<{
    Bindings: { launch: ApiLaunchContext; signal: AbortSignal };
    Variables: {
      yaPrincipal: ApiPrincipal;
      yaApiLaunch: ApiLaunchContext;
      yaApiSignal: AbortSignal;
    };
  }>();
  app.use("*", async (c, next) => {
    c.set(PRINCIPAL_VARIABLE, SUPERUSER);
    c.set(API_LAUNCH_VARIABLE, c.env.launch);
    c.set(API_SIGNAL_VARIABLE, c.env.signal);
    await next();
  });
  // The worker already bounded and decoded the body. Handing the text over
  // directly avoids re-encoding it, a second size check after any U+FFFD
  // expansion, and the text/plain Content-Type Fetch gives a string body.
  const bodies = new WeakMap<Request, string>();
  app.route(
    "/v0",
    createV0Routes(
      {
        read: (operation, caller, input = {}) =>
          read(operation, caller, agentApiReadScope(serverId, input)),
      },
      async (received) => bodies.get(received) ?? "",
    ),
  );
  return async (request, launch, signal) => {
    assertAgentV0Path(request.path);
    const received = new Request(new URL(request.path, "http://127.0.0.1"), {
      method: request.method,
      headers: {
        ...(request.contentType ? { "Content-Type": request.contentType } : {}),
        ...(request.key ? { "Idempotency-Key": request.key } : {}),
      },
    });
    if (request.body !== undefined) bodies.set(received, request.body);
    const response = await app.fetch(received, { launch, signal });
    const entries: [string, string][] = [];
    response.headers.forEach((value, name) => {
      entries.push([name, value]);
    });
    return {
      status: response.status,
      headers: forwardedReplyHeaders(entries),
      body: await response.text(),
    };
  };
}
