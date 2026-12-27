import { randomUUID } from "node:crypto";
import { CoreApiError } from "../core-api/errors.js";
import { httpReplySchema } from "../core-api/http-contracts.js";
import type { ApiReadPort } from "../core-api/read-port.js";
import {
  AGENT_CATALOG_TIMEOUT_MS,
  agentApiHttpRequest,
  agentCatalogInput,
  agentCatalogRequest,
  parseAgentCatalogReply,
} from "./controller-protocol.js";
import type { AgentApiHttpForward } from "./http-forward-port.js";

export interface AgentApiAttachment {
  id: string;
  write: (message: unknown) => void;
  /** The attached controller advertised opaque v0 HTTP forwarding. */
  agentApiHttp?: boolean;
}

type ReadInput = NonNullable<Parameters<ApiReadPort>[2]>;

/** Worker side of the agent API channel to the currently attached controller. */
export class AgentApiControllerClient {
  /** At most 16 finite catalog requests per active controller attachment. */
  private readonly pending = new Map<
    string,
    { controllerId: string; finish: (error?: Error, result?: unknown) => void }
  >();

  constructor(private readonly attached: () => AgentApiAttachment | null) {}

  read(operation: Parameters<ApiReadPort>[0], input: ReadInput) {
    const parsed = agentCatalogRequest.safeParse({
      operation,
      input: agentCatalogInput(input),
    });
    if (!parsed.success) return Promise.reject(invalidRequest());
    return this.request(
      this.attached(),
      { type: "agentApiRead", ...parsed.data },
      input.signal,
      (result) =>
        parseAgentCatalogReply(parsed.data.operation, input, result) as {
          success: boolean;
          data?: unknown;
        },
    );
  }

  /**
   * A forwarder bound to the current attachment, or undefined while it only
   * understands legacy catalog reads (an older server, or none attached).
   */
  http(): AgentApiHttpForward | undefined {
    const attached = this.attached();
    if (!attached?.agentApiHttp) return undefined;
    return (request, launch, signal) => {
      const parsed = agentApiHttpRequest.safeParse({ request, launch });
      if (!parsed.success) return Promise.reject(invalidRequest());
      return this.request(
        attached,
        { type: "agentApiHttp", ...parsed.data },
        signal,
        (result) => httpReplySchema.safeParse(result),
      ) as ReturnType<AgentApiHttpForward>;
    };
  }

  settle(controllerId: string, message: Record<string, unknown>) {
    const pending = this.pending.get(String(message.requestId));
    if (pending?.controllerId !== controllerId) return;
    if (message.ok === true) pending.finish(undefined, message.result);
    else
      pending.finish(
        CoreApiError.restore(message.error) ??
          new Error("API operation failed"),
      );
  }

  failAll(message: string) {
    for (const pending of [...this.pending.values()])
      pending.finish(new CoreApiError("controller_unavailable", message, 503));
  }

  private request(
    attached: AgentApiAttachment | null,
    message: Record<string, unknown>,
    signal: AbortSignal | undefined,
    parse: (result: unknown) => { success: boolean; data?: unknown },
  ): Promise<unknown> {
    if (!attached || attached !== this.attached() || this.pending.size >= 16)
      return Promise.reject(
        new CoreApiError(
          "controller_unavailable",
          "Catalog controller is unavailable or busy",
          503,
        ),
      );
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => abort(), AGENT_CATALOG_TIMEOUT_MS);
      const abort = () => {
        try {
          if (this.attached()?.id === attached.id)
            attached.write({
              type: "agentApiCancel",
              requestId,
              authorityRevoked:
                signal?.reason instanceof CoreApiError &&
                signal.reason.code === "forbidden",
            });
        } catch {
          /* The detach error below remains authoritative. */
        }
        finish(
          new CoreApiError(
            "controller_unavailable",
            "Catalog read cancelled",
            503,
          ),
        );
      };
      const finish = (error?: Error, result?: unknown) => {
        if (!this.pending.delete(requestId)) return;
        clearTimeout(timeout);
        signal?.removeEventListener("abort", abort);
        if (error) reject(error);
        else {
          const response = parse(result);
          if (!response.success) reject(new Error("Invalid catalog response"));
          else resolve(response.data);
        }
      };
      this.pending.set(requestId, { controllerId: attached.id, finish });
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) {
        abort();
        return;
      }
      try {
        attached.write({ ...message, requestId });
      } catch {
        finish(
          new CoreApiError(
            "controller_unavailable",
            "Catalog controller write failed",
            503,
          ),
        );
      }
    });
  }
}

const invalidRequest = () =>
  new CoreApiError("invalid_request", "Invalid API request parameters", 400);
