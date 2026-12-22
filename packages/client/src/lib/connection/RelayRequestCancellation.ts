import {
  RELAY_REQUEST_CANCEL_CAPABILITY,
  type RelayResponse,
  isCapabilityBitset,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { API_REQUEST_DEADLINE_MS } from "../../api/requestDeadline";
import { generateUUID } from "../uuid";
import type { RelayTransport } from "./RelayProtocol";

/** Preserve the caller's abort reason, including deadline errors. */
export function relayAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) return reason;
  if (reason !== undefined && reason !== null) {
    // A DOMException is not reliably `instanceof Error` across our runtimes,
    // so preserve its name rather than stringifying it into an anonymous one.
    const error = new Error(
      String((reason as { message?: unknown }).message ?? reason),
    );
    const name = (reason as { name?: unknown }).name;
    if (typeof name === "string") error.name = name;
    return error;
  }
  const error = new Error("Relay request aborted");
  error.name = "AbortError";
  return error;
}

export interface PendingRequest {
  resolve: (response: RelayResponse) => void;
  reject: (error: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  startTime?: number;
  method?: string;
  path?: string;
}

const VERSION_PATH = "/api/version";

function isVersionPath(path: string | undefined): boolean {
  return path === VERSION_PATH || path?.startsWith(`${VERSION_PATH}?`) === true;
}

/** Request cancellation and late replies belong to one logical socket. */
export class RelayRequestCancellation {
  private supportsRequestCancel: boolean | null = null;
  private probeSent = false;
  private readonly abandonedRequests = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  observeResponse(path: string, response: RelayResponse): void {
    if (
      !isVersionPath(path) ||
      response.status !== 200 ||
      !response.body ||
      typeof response.body !== "object"
    )
      return;
    const { current, capabilities, capabilityBits, deniedCapabilityBits } =
      response.body as Record<string, unknown>;
    this.supportsRequestCancel = serverHasCapability(
      {
        current: typeof current === "string" ? current : undefined,
        capabilities: Array.isArray(capabilities) ? capabilities : undefined,
        capabilityBits: isCapabilityBitset(capabilityBits)
          ? capabilityBits
          : undefined,
        deniedCapabilityBits: isCapabilityBitset(deniedCapabilityBits)
          ? deniedCapabilityBits
          : undefined,
      },
      RELAY_REQUEST_CANCEL_CAPABILITY,
    );
  }

  probeIfUnknown(
    transport: RelayTransport,
    pendingRequests: Map<string, PendingRequest>,
  ): void {
    if (
      this.supportsRequestCancel !== null ||
      this.probeSent ||
      transport.cancelRequest ||
      !transport.isConnected()
    )
      return;
    // A version request owned by the app can supply the same socket-scoped fact.
    for (const pending of pendingRequests.values())
      if (pending.method === "GET" && isVersionPath(pending.path)) return;

    this.probeSent = true;
    const id = generateUUID();
    const timeout = setTimeout(() => {
      pendingRequests.delete(id);
      this.abandon(transport, id);
    }, API_REQUEST_DEADLINE_MS);
    pendingRequests.set(id, {
      timeout,
      method: "GET",
      path: VERSION_PATH,
      resolve: () => {},
      reject: () => {},
    });
    try {
      transport.sendMessage({
        type: "request",
        id,
        method: "GET",
        path: VERSION_PATH,
        headers: { "X-Yep-Anywhere": "true" },
      });
    } catch {
      clearTimeout(timeout);
      pendingRequests.delete(id);
    }
  }

  abandon(transport: RelayTransport, id: string): void {
    // A reply may already be in flight. Forget its ID on reply, disconnect,
    // or expiry of the late-reply window.
    this.abandonedRequests.set(
      id,
      setTimeout(
        () => this.abandonedRequests.delete(id),
        API_REQUEST_DEADLINE_MS,
      ),
    );
    if (transport.cancelRequest) transport.cancelRequest(id);
    else this.sendRequestCancel(transport, id);
  }

  watchStream(
    transport: RelayTransport,
    id: string,
    signal: AbortSignal,
    onCancel: (error: Error) => void,
  ): () => void {
    const onAbort = () => {
      this.sendRequestCancel(transport, id);
      onCancel(relayAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    return () => signal.removeEventListener("abort", onAbort);
  }

  private sendRequestCancel(transport: RelayTransport, id: string): void {
    if (!this.supportsRequestCancel || !transport.isConnected()) return;
    try {
      transport.sendMessage({ type: "request_cancel", id });
    } catch {
      // Connection teardown releases the server request.
    }
  }

  consume(id: string): boolean {
    const timer = this.abandonedRequests.get(id);
    if (timer === undefined) return false;
    clearTimeout(timer);
    return this.abandonedRequests.delete(id);
  }

  reset(): void {
    for (const timer of this.abandonedRequests.values()) clearTimeout(timer);
    this.abandonedRequests.clear();
    this.supportsRequestCancel = null;
    this.probeSent = false;
  }
}
