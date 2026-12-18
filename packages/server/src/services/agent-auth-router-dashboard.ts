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

export const DASHBOARD_TELEMETRY_CAPABILITY = "dashboard-telemetry-v1";
const DASHBOARD_MAX_BYTES = 4 * 1024 * 1024;
const STREAM_HEADER_TIMEOUT_MS = 15_000;
const STREAM_MAX_FRAME_BYTES = 4 * 1024 * 1024;

export type OverviewNormalizer = (
  overview: AgentAuthRouterOverview,
  info: RouterInfo,
) => AgentAuthRouterOverview;

export interface DashboardStreamOpenResult {
  supported: true;
  stream: ReadableStream<Uint8Array>;
}

export interface DashboardStreamUnsupportedResult {
  supported: false;
}

export type DashboardStreamResult =
  | DashboardStreamOpenResult
  | DashboardStreamUnsupportedResult;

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

function sanitizeSseFrame(
  rawFrame: string,
  info: RouterInfo,
  normalizeOverview: OverviewNormalizer,
): { frame: string; revoked: boolean } {
  const normalized = rawFrame.replace(/\r\n/g, "\n");
  let eventName = "";
  const dataLines: string[] = [];
  for (const line of normalized.split("\n")) {
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).trimStart());
    }
  }
  if (eventName === "revoked") {
    return { frame: `${normalized}\n\n`, revoked: true };
  }
  if (
    (eventName === "snapshot" || eventName === "overview") &&
    dataLines.length > 0
  ) {
    try {
      const parsed = JSON.parse(dataLines.join("\n")) as unknown;
      if (eventName === "snapshot" && parsed && typeof parsed === "object") {
        const snapshot = parsed as AgentAuthRouterDashboardSnapshot;
        const sanitized: AgentAuthRouterDashboardSnapshot = {
          ...snapshot,
          overview: normalizeOverview(
            sanitizeRouterOverview(snapshot.overview),
            info,
          ),
        };
        return {
          frame: `event: snapshot\ndata: ${JSON.stringify(sanitized)}\n\n`,
          revoked: false,
        };
      }
      if (eventName === "overview" && parsed && typeof parsed === "object") {
        const overview = normalizeOverview(
          sanitizeRouterOverview(parsed as AgentAuthRouterOverview),
          info,
        );
        return {
          frame: `event: overview\ndata: ${JSON.stringify(overview)}\n\n`,
          revoked: false,
        };
      }
    } catch {
      // Forward original frame if JSON cannot be parsed; client validates too.
    }
  }
  return { frame: `${normalized}\n\n`, revoked: false };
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

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const closeDownstream = () => {
              if (streamClosed) return;
              streamClosed = true;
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
            signal.addEventListener("abort", onAbortAfterOpen, { once: true });

            const removePostOpenAbort = () => {
              signal.removeEventListener("abort", onAbortAfterOpen);
            };

            response.on("data", (chunk: Buffer) => {
              if (streamClosed) return;
              buffer += decoder.decode(chunk, { stream: true });
              if (buffer.length > STREAM_MAX_FRAME_BYTES) {
                destroyUpstream();
                removePostOpenAbort();
                closeDownstream();
                return;
              }
              let boundary = nextFrameBoundary(buffer);
              while (boundary.index !== -1) {
                const rawFrame = buffer.slice(0, boundary.index);
                buffer = buffer.slice(boundary.index + boundary.length);
                if (rawFrame.length > 0) {
                  const { frame, revoked } = sanitizeSseFrame(
                    rawFrame,
                    info,
                    normalizeOverview,
                  );
                  try {
                    controller.enqueue(encoder.encode(frame));
                  } catch {
                    destroyUpstream();
                    removePostOpenAbort();
                    streamClosed = true;
                    cleanup();
                    return;
                  }
                  if (revoked) {
                    destroyUpstream();
                    removePostOpenAbort();
                    closeDownstream();
                    return;
                  }
                }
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
          cancel() {
            streamClosed = true;
            destroyUpstream();
            cleanup();
          },
        });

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
