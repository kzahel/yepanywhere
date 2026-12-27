import type { ApiLaunchContext } from "../core-api/contracts.js";
import type {
  ApiHttpReply,
  ApiHttpRequest,
} from "../core-api/http-contracts.js";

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
