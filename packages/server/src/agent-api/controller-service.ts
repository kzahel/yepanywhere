import { SUPERUSER } from "../auth/principal.js";
import type { ApiLaunchContext } from "../core-api/contracts.js";
import { CoreApiError } from "../core-api/errors.js";
import type { ApiReadPort } from "../core-api/read-port.js";
import {
  AGENT_CATALOG_MAX_BYTES,
  agentApiHttpRequest,
  agentCatalogRequest,
  cancelAgentCatalogRequest,
} from "./controller-protocol.js";
import { createAgentApiHttpExecutor } from "./http-forwarding.js";
import type { AgentApiHttpForward } from "./http-forward-port.js";

interface AgentApiGrant {
  serverId: string;
  peerAccess?: boolean;
  peerGrantId?: string;
}

/**
 * Controller side of one hosted worker's agent API channel. Serves legacy
 * `agentApiRead` operations from workers predating opaque HTTP, and
 * `agentApiHttp` requests through this server's own current v0 routes.
 */
export class AgentApiControllerService {
  /** Bound by the worker's 16-request agent catalog window. */
  private readonly pending = new Map<string, AbortController>();
  private executor?: {
    read: ApiReadPort;
    serverId: string;
    forward: AgentApiHttpForward;
  };

  constructor(
    private readonly source: () => {
      agentApi?: AgentApiGrant;
      onAgentApiRead?: ApiReadPort;
    },
    private readonly reply: (message: Record<string, unknown>) => void,
  ) {}

  cancel(message: { requestId?: unknown; authorityRevoked?: unknown }) {
    cancelAgentCatalogRequest(this.pending, message);
  }

  cancelAll() {
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
  }

  async serve(message: Record<string, unknown>): Promise<void> {
    const requestId = String(message.requestId);
    if (this.pending.has(requestId) || this.pending.size >= 16) return;
    const controller = new AbortController();
    this.pending.set(requestId, controller);
    let reply: Record<string, unknown>;
    try {
      const result = await this.dispatch(message, controller.signal);
      if (Buffer.byteLength(JSON.stringify(result)) > AGENT_CATALOG_MAX_BYTES)
        throw new CoreApiError(
          "invalid_request",
          "Catalog response exceeds the transport limit; reduce page size",
          400,
        );
      reply = { type: "agentApiResult", requestId, ok: true, result };
    } catch (error) {
      reply = {
        type: "agentApiResult",
        requestId,
        ok: false,
        error:
          error instanceof CoreApiError
            ? { code: error.code, message: error.message, status: error.status }
            : {
                code: "internal_error",
                message: "Catalog read failed",
                status: 500,
              },
      };
    } finally {
      if (this.pending.get(requestId) === controller)
        this.pending.delete(requestId);
    }
    if (!controller.signal.aborted) this.reply(reply);
  }

  private async dispatch(
    message: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<unknown> {
    const http = message.type === "agentApiHttp";
    const parsed = http
      ? agentApiHttpRequest.safeParse({
          request: message.request,
          launch: message.launch,
        })
      : agentCatalogRequest.safeParse({
          operation: message.operation,
          input: message.input,
        });
    if (!parsed.success)
      throw new CoreApiError(
        "controller_unavailable",
        "This session's API runtime and the server are different versions; restart the server, then start a new session",
        503,
      );
    const { agentApi, onAgentApiRead: read } = this.source();
    if (!agentApi || !read)
      throw new CoreApiError(
        "controller_unavailable",
        "Agent API access is disabled",
        503,
      );
    let cancel!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      cancel = () =>
        reject(
          new CoreApiError(
            "controller_unavailable",
            "Catalog read cancelled",
            503,
          ),
        );
    });
    signal.addEventListener("abort", cancel, { once: true });
    try {
      if (signal.aborted) cancel();
      if ("request" in parsed.data) {
        if (
          this.executor?.read !== read ||
          this.executor.serverId !== agentApi.serverId
        )
          this.executor = {
            read,
            serverId: agentApi.serverId,
            forward: createAgentApiHttpExecutor(agentApi.serverId, read),
          };
        const launch = trustedLaunch(parsed.data.launch, agentApi);
        return await Promise.race([
          this.executor.forward(parsed.data.request, launch, signal),
          cancelled,
        ]);
      }
      const input = parsed.data.input;
      if (input.launch) input.launch = trustedLaunch(input.launch, agentApi);
      return await Promise.race([
        read(parsed.data.operation, SUPERUSER, { ...input, signal }),
        cancelled,
      ]);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }
}

/** The worker stamps the launch; peer authority must also match this host's grant. */
function trustedLaunch(
  launch: ApiLaunchContext,
  agentApi: AgentApiGrant,
): ApiLaunchContext {
  if (agentApi.peerAccess && launch.peerGrantId === agentApi.peerGrantId)
    return launch;
  const { peerAccess: _access, peerGrantId: _grant, ...local } = launch;
  return local;
}
