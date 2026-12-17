import { isRouterId } from "./router-launch-selection.js";

export const ROUTER_SWITCH_POOL_PATTERN = /^[a-f0-9-]{36}$/;
export const ROUTER_SWITCH_ACCOUNT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export type SessionRouterAccountTarget = {
  routerId?: string;
  poolId: string;
  accountId: string;
} | null;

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
