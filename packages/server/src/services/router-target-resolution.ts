import {
  routerConnectionLabel,
  type RouterConnection as Connection,
} from "./agent-auth-router-connection.js";
import { RouterUnavailable } from "./agent-auth-router-control.js";

/**
 * A fresh selection that omitted `routerId` and could not be resolved to
 * exactly one connected router. Its message names routers and the remedy,
 * so callers pass it through instead of substituting generic text.
 */
export class RouterTargetUnresolved extends RouterUnavailable {}

export interface UnpinnedRouterSelection {
  provider: string;
  poolId?: string;
  accountId?: string;
}

const routerNames = (routers: readonly Connection[]) =>
  routers
    .map((c) => {
      const label = routerConnectionLabel(c);
      return label === c.routerId ? label : `${label} (${c.routerId})`;
    })
    .join(", ");

/**
 * Pick the connected router that offers a selection whose caller omitted
 * `routerId`. A pool resolves by its own id, including a pool with a manual
 * account. A bare account id is a human slug that another router can reuse,
 * so it resolves only when every connected router answered: an unreachable
 * router might hold the same id. Pool ids are router-generated UUIDs, so a
 * single reachable owner is enough. `owns` reports whether one router offers
 * the selection; a rejection means that router could not be checked.
 */
export async function resolveUnpinnedRouter(
  connected: readonly Connection[],
  selection: UnpinnedRouterSelection,
  owns: (c: Connection) => Promise<boolean>,
): Promise<Connection> {
  const results = await Promise.allSettled(connected.map(owns));
  const matches = connected.filter(
    (_, i) => results[i]!.status === "fulfilled" && results[i]!.value,
  );
  const unchecked = connected.filter(
    (_, i) => results[i]!.status === "rejected",
  );
  const what = selection.poolId
    ? `Pool ${selection.poolId}`
    : `Account "${selection.accountId}"`;
  if (matches.length > 1)
    throw new RouterTargetUnresolved(
      409,
      `${what} is offered by more than one connected router: ${routerNames(matches)}. Specify routerId to choose one.`,
      "operation-rejected",
    );
  if (matches.length === 1 && (selection.poolId || !unchecked.length))
    return matches[0]!;
  if (unchecked.length)
    throw new RouterTargetUnresolved(
      503,
      matches.length
        ? `${what} was found on ${routerNames(matches)}, but ${routerNames(unchecked)} could not be checked and may use the same account id. Specify routerId, or retry when every connected router is reachable.`
        : `${what} was not found on any reachable router, and ${routerNames(unchecked)} could not be checked. Retry when it is reachable, or specify routerId.`,
      "unavailable",
    );
  throw new RouterTargetUnresolved(
    404,
    `${what} is not offered for ${selection.provider} by any connected router. Use selection to find pool and account ids and their routerId.`,
    "operation-rejected",
  );
}
