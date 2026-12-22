import {
  RELAY_REQUEST_CANCEL_CAPABILITY,
  type RelayResponse,
  isCapabilityBitset,
  serverHasCapability,
} from "@yep-anywhere/shared";
import { API_REQUEST_DEADLINE_MS } from "../../api/requestDeadline";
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

/** Request cancellation and late replies belong to one logical socket. */
export class RelayRequestCancellation {
  private supportsRequestCancel = false;
  private readonly abandonedRequests = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  observeResponse(path: string, response: RelayResponse): void {
    if (
      !/^\/api\/version(?:\?|$)/.test(path) ||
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
      if (this.sendRequestCancel(transport, id))
        onCancel(relayAbortError(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
    return () => signal.removeEventListener("abort", onAbort);
  }

  private sendRequestCancel(transport: RelayTransport, id: string): boolean {
    if (!this.supportsRequestCancel || !transport.isConnected()) return false;
    try {
      transport.sendMessage({ type: "request_cancel", id });
    } catch {
      // Connection teardown releases the server request.
    }
    return true;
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
    this.supportsRequestCancel = false;
  }
}
