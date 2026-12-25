import { isRouterId } from "./router-launch-selection.js";

export const ROUTER_SWITCH_POOL_PATTERN = /^[a-f0-9-]{36}$/;
export const ROUTER_SWITCH_ACCOUNT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export type SessionRouterAccountTarget = {
  routerId?: string;
  poolId: string;
  accountId: string;
} | null;

/** Why a session cannot move to the requested router account. */
export class SessionRouterSwitchError extends Error {
  constructor(
    readonly code:
      | "session_not_found"
      | "invalid_provider"
      | "separate_stores"
      | "session_reconnecting"
      | "unsupported",
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

/** The Web UI route preserves its existing body compatibility. */
export function parseLegacyRouterAccountTarget(
  body: {
    routerId?: unknown;
    routerPoolId?: unknown;
    routerAccountId?: unknown;
    direct?: unknown;
  } | null,
): SessionRouterAccountTarget | undefined {
  if (body === null || typeof body !== "object") return undefined;
  if (body.direct === true)
    return body.routerId === undefined &&
      body.routerPoolId === undefined &&
      body.routerAccountId === undefined
      ? null
      : undefined;
  if (
    (body.routerId === undefined || isRouterId(body.routerId)) &&
    typeof body.routerPoolId === "string" &&
    ROUTER_SWITCH_POOL_PATTERN.test(body.routerPoolId) &&
    typeof body.routerAccountId === "string" &&
    ROUTER_SWITCH_ACCOUNT_PATTERN.test(body.routerAccountId)
  )
    return {
      ...(body.routerId !== undefined ? { routerId: body.routerId } : {}),
      poolId: body.routerPoolId,
      accountId: body.routerAccountId,
    };
  return undefined;
}
