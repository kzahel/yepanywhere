import type { RelayResponse } from "@yep-anywhere/shared";
import type {
  PublicShareConnection,
  PublicShareReadOptions,
} from "./publicShareRelayConnection";
import { PublicShareRelayError } from "./publicShareRelayResponse";

/** A share link without `h=` is read from the server that served this page. */
export function isDirectPublicShare(share: { relayUsername: string }): boolean {
  return share.relayUsername === "";
}

/**
 * The page's origin answered a share read with something other than the share
 * API: a static host of the viewer, for a link that lost its relay host.
 */
export class PublicShareNotServedHereError extends Error {
  constructor() {
    super("This site does not serve this share");
    this.name = "PublicShareNotServedHereError";
  }
}

const DIRECT_TIMEOUT_MS = 30_000;

/** Fetches a same-origin share route; a network failure can be retried. */
export async function fetchPublicShareDirect(
  path: string,
  init: RequestInit,
): Promise<Response> {
  try {
    return await fetch(path, { ...init, cache: "no-store" });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new PublicShareRelayError("Could not reach the server", 0, true);
  }
}

/**
 * Reads a direct response's JSON. A page, or a route that is not there, means
 * this origin serves no shares; any other answer comes from something in front
 * of the server, such as a proxy whose server is restarting.
 */
export async function readPublicShareDirectJson(
  response: Response,
): Promise<{ body: unknown }> {
  const { ok, status } = response;
  if (response.headers.get("content-type")?.includes("json"))
    return { body: (await response.json()) as unknown };
  if (ok || status === 404 || status === 405)
    throw new PublicShareNotServedHereError();
  throw new PublicShareRelayError(
    `Share request failed (HTTP ${status})`,
    status,
    status >= 500,
  );
}

/** The JSON share routes over same-origin HTTP, in the relay's response form. */
export class PublicShareDirectConnection implements PublicShareConnection {
  private readonly controller = new AbortController();
  private readonly abort = () => this.close();

  constructor(private readonly signal?: AbortSignal) {
    signal?.addEventListener("abort", this.abort, { once: true });
    if (signal?.aborted) this.abort();
  }

  /** The relay's response ceiling does not apply to a direct read. */
  async request(
    path: string,
    _maxResponseBytes?: number,
    { headers, timeoutMs = DIRECT_TIMEOUT_MS }: PublicShareReadOptions = {},
  ): Promise<RelayResponse> {
    const timedOut = new AbortController();
    const expire = () => timedOut.abort();
    const timer = setTimeout(expire, timeoutMs);
    this.controller.signal.addEventListener("abort", expire, { once: true });
    if (this.controller.signal.aborted) expire();
    try {
      const response = await fetchPublicShareDirect(path, {
        headers,
        signal: timedOut.signal,
      });
      const json = await readPublicShareDirectJson(response);
      return {
        type: "response",
        id: "",
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: json.body,
      };
    } catch (error) {
      if (!timedOut.signal.aborted) throw error;
      if (!this.controller.signal.aborted)
        throw new PublicShareRelayError("Share request timed out", 0, true);
      const cancelled = new Error("Share request cancelled");
      cancelled.name = "AbortError";
      throw cancelled;
    } finally {
      clearTimeout(timer);
      this.controller.signal.removeEventListener("abort", expire);
    }
  }

  isTerminal(): boolean {
    return this.controller.signal.aborted;
  }

  close(): void {
    this.signal?.removeEventListener("abort", this.abort);
    this.controller.abort();
  }
}
