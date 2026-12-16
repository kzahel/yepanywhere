export const ROUTER_SWITCH_POOL_PATTERN = /^[a-f0-9-]{36}$/;
export const ROUTER_SWITCH_ACCOUNT_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
export type SessionRouterAccountTarget = {
  poolId: string;
  accountId: string;
} | null;

/** The Web UI route preserves its existing body compatibility. */
export function parseLegacyRouterAccountTarget(body: {
  routerPoolId?: unknown;
  routerAccountId?: unknown;
  direct?: unknown;
}): SessionRouterAccountTarget | undefined {
  if (body.direct === true)
    return body.routerPoolId === undefined && body.routerAccountId === undefined
      ? null
      : undefined;
  if (
    typeof body.routerPoolId === "string" &&
    ROUTER_SWITCH_POOL_PATTERN.test(body.routerPoolId) &&
    typeof body.routerAccountId === "string" &&
    ROUTER_SWITCH_ACCOUNT_PATTERN.test(body.routerAccountId)
  )
    return { poolId: body.routerPoolId, accountId: body.routerAccountId };
  return undefined;
}
