import http from "node:http";
import https from "node:https";
import type {
  AgentAuthRouterDashboardRange,
  AgentAuthRouterDashboardResponse,
  AgentAuthRouterDashboardSnapshot,
  AgentAuthRouterOverview,
} from "@yep-anywhere/shared/agent-auth-router";
import {
  routerEndpoint,
  type RouterConnection,
  type RouterInfo,
} from "./agent-auth-router-connection.js";
import {
  hostedRouterOrigin,
  routerRequest,
  routerTransportFailure,
  RouterUnavailable,
  sanitizeRouterOverview,
  validateRouterSocket,
} from "./agent-auth-router-control.js";

const DASHBOARD_TELEMETRY_CAPABILITY = "dashboard-telemetry-v1";
const DASHBOARD_MAX_BYTES = 4 * 1024 * 1024;
const STREAM_HEADER_TIMEOUT_MS = 15_000;
const STREAM_MAX_FRAME_BYTES = 4 * 1024 * 1024;
const STREAM_HIGH_WATER_MARK_BYTES = 256 * 1024;
const STREAM_SLOW_CONSUMER_TIMEOUT_MS = 30_000;

const ALLOWED_SSE_EVENTS = new Set([
  "snapshot",
  "live",
  "request",
  "overview",
  "revoked",
]);

/** Adds what YA knows to an overview, or to whatever a router sent as one. */
export type OverviewNormalizer = <Overview>(
  overview: Overview,
  info: RouterInfo,
) => Overview &
  Pick<AgentAuthRouterOverview, "canManagePools" | "admissionRefresh">;

interface DashboardStreamOpenResult {
  supported: true;
  stream: ReadableStream<Uint8Array>;
}

interface DashboardStreamUnsupportedResult {
  supported: false;
}

export type DashboardStreamResult =
  | DashboardStreamOpenResult
  | DashboardStreamUnsupportedResult;

export interface DashboardStreamOptions {
  /** Override queuing strategy high-water mark (bytes) for tests. */
  highWaterMarkBytes?: number;
  /** Override slow-consumer disconnect timeout (ms) for tests. */
  slowConsumerTimeoutMs?: number;
}

export async function fetchRouterDashboard(
  connection: RouterConnection,
  info: RouterInfo,
  range: AgentAuthRouterDashboardRange,
  normalizeOverview: OverviewNormalizer,
  fallbackOverview: () => Promise<AgentAuthRouterOverview>,
): Promise<AgentAuthRouterDashboardResponse> {
  if (!info.capabilities.includes(DASHBOARD_TELEMETRY_CAPABILITY)) {
    return {
      telemetrySupported: false,
      range,
      overview: await fallbackOverview(),
    };
  }
  try {
    const payload = await routerRequest<AgentAuthRouterDashboardSnapshot>(
      routerEndpoint(connection),
      "/v1/dashboard",
      connection.token,
      { range },
      { maxBytes: DASHBOARD_MAX_BYTES },
    );
    return {
      ...payload,
      telemetrySupported: true,
      overview: normalizeOverview(
        sanitizeRouterOverview(payload.overview),
        info,
      ),
    };
  } catch (error) {
    if (error instanceof RouterUnavailable && error.status === 404) {
      return {
        telemetrySupported: false,
        range,
        overview: await fallbackOverview(),
      };
    }
    throw error;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Strictly allowlist known AAR SSE events and drop unknown or unparseable
 * frames. Pure comment frames (e.g. `: keepalive`) pass through unchanged.
 */
function sanitizeSseFrame(
  rawFrame: string,
  info: RouterInfo,
  normalizeOverview: OverviewNormalizer,
): { frame: string; revoked: boolean } | null {
  const normalized = rawFrame.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n").filter((line) => line.length > 0);
  if (lines.length === 0) return null;

  if (lines.every((line) => line.startsWith(":"))) {
    return { frame: `${lines.join("\n")}\n\n`, revoked: false };
  }

  let eventName = "";
  const dataLines: string[] = [];
  for (const line of lines) {
    if (line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }

  if (!ALLOWED_SSE_EVENTS.has(eventName)) {
    return null;
  }

  if (eventName === "revoked") {
    return { frame: "event: revoked\ndata: {}\n\n", revoked: true };
  }

  if (dataLines.length === 0) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(dataLines.join("\n"));
  } catch {
    return null;
  }
  if (!isPlainRecord(parsed)) {
    return null;
  }

  if (eventName === "snapshot") {
    const sanitized = {
      ...parsed,
      overview: normalizeOverview(
        sanitizeRouterOverview(parsed.overview),
        info,
      ),
    };
    return {
      frame: `event: snapshot\ndata: ${JSON.stringify(sanitized)}\n\n`,
      revoked: false,
    };
  }

  if (eventName === "overview") {
    const overview = normalizeOverview(sanitizeRouterOverview(parsed), info);
    return {
      frame: `event: overview\ndata: ${JSON.stringify(overview)}\n\n`,
      revoked: false,
    };
  }

  return {
    frame: `event: ${eventName}\ndata: ${JSON.stringify(parsed)}\n\n`,
    revoked: false,
  };
}

function nextFrameBoundary(buffer: string): { index: number; length: number } {
  const lf = buffer.indexOf("\n\n");
  const crlf = buffer.indexOf("\r\n\r\n");
  if (lf === -1 && crlf === -1) return { index: -1, length: 0 };
  if (lf !== -1 && (crlf === -1 || lf < crlf)) return { index: lf, length: 2 };
  return { index: crlf, length: 4 };
}

export async function openRouterDashboardStream(
  connection: RouterConnection,
  info: RouterInfo,
  range: AgentAuthRouterDashboardRange,
  signal: AbortSignal,
  normalizeOverview: OverviewNormalizer,
  options: DashboardStreamOptions = {},
): Promise<DashboardStreamResult> {
  if (!info.capabilities.includes(DASHBOARD_TELEMETRY_CAPABILITY)) {
    return { supported: false };
  }
  const endpoint = routerEndpoint(connection);
  if (typeof endpoint === "string") validateRouterSocket(endpoint);
  else hostedRouterOrigin(endpoint.origin);

  if (signal.aborted) {
    throw new RouterUnavailable(499, "Client disconnected", "unavailable");
  }

  const highWaterMarkBytes =
    options.highWaterMarkBytes ?? STREAM_HIGH_WATER_MARK_BYTES;
  const slowConsumerTimeoutMs =
    options.slowConsumerTimeoutMs ?? STREAM_SLOW_CONSUMER_TIMEOUT_MS;

  return new Promise<DashboardStreamResult>((resolveResult, reject) => {
    const remote =
      typeof endpoint !== "string" ? new URL(endpoint.origin) : undefined;
    const path = `/v1/dashboard/stream?range=${encodeURIComponent(range)}`;
    let settled = false;
    let upstreamRes: http.IncomingMessage | undefined;
    let cleanedUp = false;

    const request = (remote ? https : http).request(
      {
        ...(remote
          ? {
              hostname: remote.hostname.replace(/^\[|\]$/g, ""),
              port: remote.port || 443,
              protocol: "https:",
              rejectUnauthorized: true,
            }
          : { socketPath: endpoint as string }),
        path: remote ? `/control${path}` : path,
        method: "GET",
        headers: {
          host: remote?.host ?? "localhost",
          accept: "text/event-stream",
          authorization: `Bearer ${connection.token}`,
        },
      },
      (response) => {
        clearTimeout(headerTimer);
        upstreamRes = response;
        if (signal.aborted) {
          destroyUpstream();
          if (!settled) {
            settled = true;
            reject(
              new RouterUnavailable(499, "Client disconnected", "unavailable"),
            );
          }
          return;
        }
        if (response.statusCode === 404) {
          destroyUpstream();
          if (!settled) {
            settled = true;
            resolveResult({ supported: false });
          }
          return;
        }
        if (response.statusCode !== 200) {
          const status = response.statusCode ?? 503;
          destroyUpstream();
          if (!settled) {
            settled = true;
            reject(
              new RouterUnavailable(
                status,
                status === 401
                  ? "Router connection revoked. Finish disconnecting in Settings → Providers, then reconnect for new sessions. Existing sessions cannot adopt a new pairing."
                  : "Router dashboard stream unavailable.",
                status === 401 ? "revoked" : "operation-rejected",
              ),
            );
          }
          return;
        }

        const encoder = new TextEncoder();
        const decoder = new TextDecoder();
        let buffer = "";
        let streamClosed = false;
        let pausedForBackpressure = false;
        let backpressureTimer: ReturnType<typeof setTimeout> | undefined;

        const clearBackpressureTimer = () => {
          if (backpressureTimer !== undefined) {
            clearTimeout(backpressureTimer);
            backpressureTimer = undefined;
          }
        };

        const stream = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              const closeDownstream = () => {
                if (streamClosed) return;
                streamClosed = true;
                clearBackpressureTimer();
                cleanup();
                try {
                  controller.close();
                } catch {
                  // Controller already closed or errored.
                }
              };

              const onAbortAfterOpen = () => {
                destroyUpstream();
                closeDownstream();
              };

              if (signal.aborted) {
                onAbortAfterOpen();
                return;
              }
              signal.addEventListener("abort", onAbortAfterOpen, {
                once: true,
              });

              const removePostOpenAbort = () => {
                signal.removeEventListener("abort", onAbortAfterOpen);
              };

              const disconnect = () => {
                destroyUpstream();
                removePostOpenAbort();
                closeDownstream();
              };

              /** Stop reading until a pull, and drop a consumer that never pulls. */
              const pauseForConsumer = () => {
                pausedForBackpressure = true;
                response.pause();
                backpressureTimer = setTimeout(() => {
                  backpressureTimer = undefined;
                  disconnect();
                }, slowConsumerTimeoutMs);
              };

              /** Send one frame downstream; false once the stream has ended. */
              const deliverFrame = (rawFrame: string): boolean => {
                const sanitized = sanitizeSseFrame(
                  rawFrame,
                  info,
                  normalizeOverview,
                );
                if (!sanitized) return true;
                try {
                  controller.enqueue(encoder.encode(sanitized.frame));
                } catch {
                  destroyUpstream();
                  removePostOpenAbort();
                  streamClosed = true;
                  clearBackpressureTimer();
                  cleanup();
                  return false;
                }
                if (sanitized.revoked) {
                  disconnect();
                  return false;
                }
                if (
                  controller.desiredSize !== null &&
                  controller.desiredSize <= 0 &&
                  !pausedForBackpressure
                ) {
                  pauseForConsumer();
                }
                return true;
              };

              response.on("data", (chunk: Buffer) => {
                if (streamClosed) return;
                buffer += decoder.decode(chunk, { stream: true });
                if (buffer.length > STREAM_MAX_FRAME_BYTES) {
                  disconnect();
                  return;
                }
                let boundary = nextFrameBoundary(buffer);
                while (boundary.index !== -1) {
                  const rawFrame = buffer.slice(0, boundary.index);
                  buffer = buffer.slice(boundary.index + boundary.length);
                  if (rawFrame.length > 0 && !deliverFrame(rawFrame)) return;
                  boundary = nextFrameBoundary(buffer);
                }
              });

              response.on("end", () => {
                removePostOpenAbort();
                closeDownstream();
              });

              response.on("close", () => {
                removePostOpenAbort();
                closeDownstream();
              });

              response.on("error", () => {
                removePostOpenAbort();
                closeDownstream();
              });
            },
            pull() {
              clearBackpressureTimer();
              if (
                pausedForBackpressure &&
                !streamClosed &&
                !response.destroyed
              ) {
                pausedForBackpressure = false;
                response.resume();
              }
            },
            cancel() {
              streamClosed = true;
              pausedForBackpressure = false;
              clearBackpressureTimer();
              destroyUpstream();
              cleanup();
            },
          },
          new ByteLengthQueuingStrategy({ highWaterMark: highWaterMarkBytes }),
        );

        settled = true;
        resolveResult({ supported: true, stream });
      },
    );

    const destroyUpstream = () => {
      if (upstreamRes && !upstreamRes.destroyed) {
        upstreamRes.destroy();
      }
      if (!request.destroyed) {
        request.destroy();
      }
    };

    const onPreOpenAbort = () => {
      destroyUpstream();
      cleanup();
      if (!settled) {
        settled = true;
        reject(
          new RouterUnavailable(499, "Client disconnected", "unavailable"),
        );
      }
    };

    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(headerTimer);
      signal.removeEventListener("abort", onPreOpenAbort);
    };

    const headerTimer = setTimeout(() => {
      destroyUpstream();
      if (!settled) {
        settled = true;
        cleanup();
        reject(routerTransportFailure(endpoint));
      }
    }, STREAM_HEADER_TIMEOUT_MS);

    signal.addEventListener("abort", onPreOpenAbort, { once: true });

    request.on("error", (error) => {
      if (!settled) {
        settled = true;
        cleanup();
        reject(routerTransportFailure(endpoint, error));
      }
    });

    request.on("close", () => {
      clearTimeout(headerTimer);
    });

    request.end();
  });
}
