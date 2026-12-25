import type {
  AgentAuthRouterDashboardLive,
  AgentAuthRouterDashboardRange,
  AgentAuthRouterDashboardRequest,
  AgentAuthRouterDashboardResponse,
  AgentAuthRouterDashboardSnapshot,
  AgentAuthRouterOverview,
} from "@yep-anywhere/shared/agent-auth-router";
import { getSourceRuntimeRegistry } from "../lib/sourceRuntime";
import { fetchJSON } from "./sourceApiFetch";

const CONNECTIONS = "/agent-auth-router/connections";

export function fetchRouterDashboard(
  connectionId: string,
  range: AgentAuthRouterDashboardRange = "1h",
  signal?: AbortSignal,
): Promise<AgentAuthRouterDashboardResponse> {
  return fetchJSON<AgentAuthRouterDashboardResponse>(
    `${CONNECTIONS}/${encodeURIComponent(connectionId)}/dashboard`,
    {
      method: "POST",
      body: JSON.stringify({ range }),
      signal,
    },
  );
}

export interface RouterDashboardStreamHandlers {
  onSnapshot: (snapshot: AgentAuthRouterDashboardSnapshot) => void;
  onLive: (live: AgentAuthRouterDashboardLive) => void;
  onRequest: (request: AgentAuthRouterDashboardRequest) => void;
  onOverview: (overview: AgentAuthRouterOverview) => void;
  onRevoked: () => void;
}

export type RouterDashboardStreamExit =
  | { kind: "aborted" }
  | { kind: "unsupported" }
  | { kind: "revoked" }
  | { kind: "closed" };

export function isRevokedRouterError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; status?: unknown };
  return candidate.code === "revoked" || candidate.status === 401;
}

function nextSseBoundary(buffer: string): { index: number; length: number } {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf === -1 && crlf === -1) return { index: -1, length: 0 };
  if (lf !== -1 && (crlf === -1 || lf < crlf)) return { index: lf, length: 2 };
  return { index: crlf, length: 4 };
}

function parseSseFrame(raw: string): { event: string; data: string } | null {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of raw.replace(/\r\n/g, "\n").split("\n")) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (!dataLines.length && event !== "revoked") return null;
  return { event, data: dataLines.join("\n") };
}

/** Hand one frame to its handler; a frame that ends the stream returns why. */
function deliverDashboardFrame(
  { event, data }: { event: string; data: string },
  handlers: RouterDashboardStreamHandlers,
): RouterDashboardStreamExit | null {
  if (event === "revoked") {
    handlers.onRevoked();
    return { kind: "revoked" };
  }
  if (event === "unsupported") return { kind: "unsupported" };
  if (!data) return null;
  const payload = JSON.parse(data) as unknown;
  if (event === "snapshot") {
    handlers.onSnapshot(payload as AgentAuthRouterDashboardSnapshot);
  } else if (event === "live") {
    handlers.onLive(payload as AgentAuthRouterDashboardLive);
  } else if (event === "request") {
    handlers.onRequest(payload as AgentAuthRouterDashboardRequest);
  } else if (event === "overview") {
    handlers.onOverview(payload as AgentAuthRouterOverview);
  }
  return null;
}

async function readDashboardFrames(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  handlers: RouterDashboardStreamHandlers,
  signal: AbortSignal,
): Promise<RouterDashboardStreamExit> {
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    if (signal.aborted) return { kind: "aborted" };
    buffer += decoder.decode(chunk.value, { stream: true });
    let boundary = nextSseBoundary(buffer);
    while (boundary.index !== -1) {
      const frame = parseSseFrame(buffer.slice(0, boundary.index));
      buffer = buffer.slice(boundary.index + boundary.length);
      const exit = frame && deliverDashboardFrame(frame, handlers);
      if (exit) return exit;
      boundary = nextSseBoundary(buffer);
    }
  }
  return signal.aborted ? { kind: "aborted" } : { kind: "closed" };
}

/** The error a response that is not an event stream describes. */
async function readStreamRefusal(
  response: Response,
): Promise<{ message: string; code?: string }> {
  const refusal: { message: string; code?: string } = {
    message: `Router dashboard stream failed (${response.status})`,
  };
  try {
    const payload = (await response.json()) as {
      error?: unknown;
      code?: unknown;
    };
    if (typeof payload.error === "string" && payload.error) {
      refusal.message = payload.error;
    }
    if (typeof payload.code === "string" && payload.code) {
      refusal.code = payload.code;
    }
  } catch {
    await response.body?.cancel().catch(() => {});
  }
  return refusal;
}

/** Why a request that never got a response ended, or null for a real failure. */
function connectFailureExit(
  error: unknown,
  signal: AbortSignal,
): RouterDashboardStreamExit | null {
  if (signal.aborted) return { kind: "aborted" };
  if (
    error &&
    typeof error === "object" &&
    (error as { status?: unknown }).status === 404
  ) {
    return { kind: "unsupported" };
  }
  return isRevokedRouterError(error) ? { kind: "revoked" } : null;
}

/**
 * Consume the YA server's router dashboard SSE stream over either direct HTTP
 * or the encrypted relay transport (`transport.fetchStream`). Aborting `signal`
 * cancels the reader immediately so the server tears down its upstream AAR stream.
 */
export async function streamRouterDashboard(
  connectionId: string,
  range: AgentAuthRouterDashboardRange,
  handlers: RouterDashboardStreamHandlers,
  signal: AbortSignal,
): Promise<RouterDashboardStreamExit> {
  if (signal.aborted) return { kind: "aborted" };
  const transport =
    getSourceRuntimeRegistry().getCurrentSourceRuntime().transport;
  const path = `${CONNECTIONS}/${encodeURIComponent(connectionId)}/dashboard/stream?range=${encodeURIComponent(range)}`;
  const init: RequestInit = {
    headers: { Accept: "text/event-stream" },
    signal,
  };
  let response: Response;
  try {
    response = await (transport.fetchStream
      ? transport.fetchStream(path, init)
      : transport.fetchResponse(path, init));
  } catch (error) {
    const exit = connectFailureExit(error, signal);
    if (!exit) throw error;
    if (exit.kind === "revoked") handlers.onRevoked();
    return exit;
  }
  if (signal.aborted) {
    await response.body?.cancel().catch(() => {});
    return { kind: "aborted" };
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    return { kind: "unsupported" };
  }
  if (
    !response.ok ||
    !response.headers.get("Content-Type")?.includes("text/event-stream") ||
    !response.body
  ) {
    const { message, code } = await readStreamRefusal(response);
    if (code === "revoked" || response.status === 401) {
      handlers.onRevoked();
      return { kind: "revoked" };
    }
    throw Object.assign(new Error(message), {
      status: response.status,
      ...(code ? { code } : {}),
    });
  }

  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await readDashboardFrames(reader, handlers, signal);
  } finally {
    signal.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
