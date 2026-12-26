import type {
  FleetHostSummary,
  FleetInboxEvent,
  FleetInboxResponse,
} from "@yep-anywhere/shared";
import { getSourceRuntimeRegistry } from "../lib/sourceRuntime";
import { readSseFrames, type SseFrame } from "../lib/sseFrames";
import { fetchJSON } from "./sourceApiFetch";

/** One pending request, as the v0 requests read lists it. */
export interface FleetPendingRequest {
  id: string;
  kind: "permission" | "question";
  description: string;
  toolName?: string;
  canRespond: boolean;
}

export type FleetRequestResponse = "approve" | "deny";

const sessionPath = (serverId: string, sessionId: string) =>
  `/fleet/servers/${encodeURIComponent(serverId)}/sessions/${encodeURIComponent(sessionId)}`;

export function getFleetInbox(
  signal?: AbortSignal,
): Promise<FleetInboxResponse> {
  return fetchJSON<FleetInboxResponse>("/fleet/inbox", { signal });
}

/** Ask the hub to retry one peer, or every peer; it answers without waiting. */
export function refreshFleetPeer(serverId?: string): Promise<{ ok: true }> {
  return fetchJSON<{ ok: true }>("/fleet/refresh", {
    method: "POST",
    body: JSON.stringify(serverId ? { serverId } : {}),
  });
}

export function getFleetSessionRequests(
  serverId: string,
  sessionId: string,
): Promise<{ items: FleetPendingRequest[] }> {
  return fetchJSON<{ items: FleetPendingRequest[] }>(
    `${sessionPath(serverId, sessionId)}/requests`,
  );
}

/** Answer a pending tool approval. The receipt may still be dispatching. */
export function respondFleetSessionRequest(
  serverId: string,
  sessionId: string,
  requestId: string,
  response: FleetRequestResponse,
): Promise<unknown> {
  return fetchJSON<unknown>(
    `${sessionPath(serverId, sessionId)}/requests/${encodeURIComponent(requestId)}/response`,
    { method: "POST", body: JSON.stringify({ response }) },
  );
}

export interface FleetEventHandlers {
  onSnapshot: (snapshot: FleetInboxResponse) => void;
  /** One host's status or health changed; its rows are unchanged. */
  onHostStatus: (host: FleetHostSummary) => void;
  /** Rows changed: reread the snapshot. */
  onUpdated: (revision: number) => void;
}

export type FleetEventsExit =
  | { kind: "aborted" }
  /** The server does not serve the fleet routes. */
  | { kind: "unsupported" }
  /** This browser is not the authenticated owner. */
  | { kind: "forbidden" }
  | { kind: "closed" };

function httpStatus(error: unknown): number | undefined {
  if (!error || typeof error !== "object") return undefined;
  const status = (error as { status?: unknown }).status;
  return typeof status === "number" ? status : undefined;
}

/** How a refusal ends the stream, or null for a failure worth retrying. */
function refusalExit(status: number | undefined): FleetEventsExit | null {
  if (status === 403 || status === 401) return { kind: "forbidden" };
  if (status === 404) return { kind: "unsupported" };
  return null;
}

/** Whether a failed fleet request was refused for lack of owner proof. */
export function isFleetForbidden(error: unknown): boolean {
  return refusalExit(httpStatus(error))?.kind === "forbidden";
}

function deliverFleetFrame(
  { data }: SseFrame,
  handlers: FleetEventHandlers,
): void {
  if (!data) return;
  const event = JSON.parse(data) as FleetInboxEvent;
  if (event.type === "fleet-snapshot") handlers.onSnapshot(event.snapshot);
  else if (event.type === "fleet-host-status")
    handlers.onHostStatus(event.host);
  else if (event.type === "fleet-updated") handlers.onUpdated(event.revision);
}

/**
 * Follow `GET /api/fleet/events` until it ends, over direct HTTP or the
 * encrypted relay transport (`transport.fetchStream`). Every connection
 * starts with a snapshot. Aborting `signal` cancels the read at once, so the
 * server drops its subscriber. Rejects for a failure worth retrying.
 */
export async function subscribeFleetEvents(
  handlers: FleetEventHandlers,
  signal: AbortSignal,
): Promise<FleetEventsExit> {
  if (signal.aborted) return { kind: "aborted" };
  const transport =
    getSourceRuntimeRegistry().getCurrentSourceRuntime().transport;
  const path = "/fleet/events";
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
    if (signal.aborted) return { kind: "aborted" };
    const exit = refusalExit(httpStatus(error));
    if (!exit) throw error;
    return exit;
  }
  const refusal = signal.aborted
    ? ({ kind: "aborted" } as const)
    : refusalExit(response.ok ? undefined : response.status);
  if (refusal) {
    await response.body?.cancel().catch(() => {});
    return refusal;
  }
  if (
    !response.ok ||
    !response.headers.get("Content-Type")?.includes("text/event-stream") ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => {});
    throw Object.assign(
      new Error(`Fleet event stream failed (${response.status})`),
      { status: response.status },
    );
  }

  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await readSseFrames(
      reader,
      (frame) => deliverFleetFrame(frame, handlers),
      signal,
    );
    return signal.aborted ? { kind: "aborted" } : { kind: "closed" };
  } finally {
    signal.removeEventListener("abort", onAbort);
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
