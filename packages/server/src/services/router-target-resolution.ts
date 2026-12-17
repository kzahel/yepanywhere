import type { AgentAuthRouterIssueCode } from "@yep-anywhere/shared";
import {
  routerConnectionLabel,
  type RouterConnection as Connection,
} from "./agent-auth-router-connection.js";
import { RouterUnavailable } from "./agent-auth-router-control.js";

/** Deadline for each discovery request while resolving an unpinned router. */
export const ROUTER_PROBE_TIMEOUT_MS = 5_000;
/**
 * How long a pool lookup that has found its router still waits for slower
 * routers, so a pool duplicated on a healthy router is still refused.
 */
export const ROUTER_POOL_GRACE_MS = 1_000;

/**
 * A fresh selection that omitted `routerId` and could not be resolved to
 * exactly one connected router. Its message names routers and the remedy,
 * so callers pass it through instead of substituting generic text.
 */
export class RouterTargetUnresolved extends RouterUnavailable {}

/**
 * The receipt failure code for a refusal to resolve an unpinned router,
 * whether raised directly or carried by a launch-step wrapper.
 */
export function routerTargetFailureCode(error: unknown): string | undefined {
  const refusal =
    error instanceof RouterTargetUnresolved
      ? error
      : (error as { refusal?: unknown } | null)?.refusal;
  if (!(refusal instanceof RouterTargetUnresolved)) return undefined;
  if (refusal.status === 409) return "router_ambiguous";
  return refusal.status >= 500
    ? "router_unavailable"
    : "router_selection_not_found";
}

export interface UnpinnedRouterSelection {
  provider: string;
  poolId?: string;
  accountId?: string;
}

/**
 * What one router offers for the selection. `disabled` is a bare account
 * the router lists but has disabled; it counts only when no router offers
 * an enabled one, so AAR's own refusal can name the problem.
 */
export type RouterOffer = "offered" | "disabled" | "none";

/** Failures that say the router cannot serve this launch at all. */
const DEFINITIVE_FAILURES: ReadonlySet<AgentAuthRouterIssueCode> = new Set([
  "revoked",
  "protocol-mismatch",
  "identity-mismatch",
  "unsupported",
  "pairing-pending",
  "unsafe-socket",
]);

/** Whether a probe failure leaves the router's answer unknown. */
function leavesUnchecked(error: unknown): boolean {
  if (!(error instanceof RouterUnavailable)) return true;
  if (DEFINITIVE_FAILURES.has(error.code)) return false;
  return error.status >= 500 || error.code === "unavailable";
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
 * account. Pool ids are router-generated UUIDs, so once one router offers
 * the pool, slower routers get a short grace and are then left unchecked.
 * A bare account id is a human slug that another router can reuse, so it
 * resolves only when every connected router answered. A router that fails
 * definitively (revoked, incompatible) cannot serve the launch and counts
 * as offering nothing; a transport or server failure leaves it unchecked.
 */
export async function resolveUnpinnedRouter(
  connected: readonly Connection[],
  selection: UnpinnedRouterSelection,
  offer: (c: Connection) => Promise<RouterOffer>,
  graceMs = ROUTER_POOL_GRACE_MS,
): Promise<Connection> {
  const answers: (RouterOffer | "unchecked" | undefined)[] = connected.map(
    () => undefined,
  );
  let found: () => void = () => {};
  const firstOffer = new Promise<void>((resolve) => (found = resolve));
  const all = Promise.all(
    connected.map((c, i) =>
      offer(c).then(
        (answer) => {
          answers[i] = answer;
          if (answer === "offered") found();
        },
        (error: unknown) => {
          answers[i] = leavesUnchecked(error) ? "unchecked" : "none";
        },
      ),
    ),
  );
  if (selection.poolId) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let decided = false;
    const grace = firstOffer.then(() =>
      decided
        ? undefined
        : new Promise<void>((resolve) => {
            timer = setTimeout(resolve, graceMs);
          }),
    );
    try {
      await Promise.race([all, grace]);
    } finally {
      decided = true;
      clearTimeout(timer);
    }
  } else {
    await all;
  }
  const answered = (kind: RouterOffer) =>
    connected.filter((_, i) => answers[i] === kind);
  const offered = answered("offered");
  const disabled = answered("disabled");
  const unchecked = connected.filter(
    (_, i) => answers[i] === undefined || answers[i] === "unchecked",
  );
  const what = selection.poolId
    ? `Pool ${selection.poolId}`
    : `Account "${selection.accountId}"`;
  const ambiguous = (routers: Connection[]) =>
    new RouterTargetUnresolved(
      409,
      `${what} is offered by more than one connected router: ${routerNames(routers)}. Specify routerId to choose one.`,
      "operation-rejected",
    );
  if (offered.length > 1) throw ambiguous(offered);
  if (offered.length === 1 && selection.poolId) return offered[0]!;
  if (unchecked.length) {
    const matches = [...offered, ...disabled];
    throw new RouterTargetUnresolved(
      503,
      matches.length
        ? `${what} was found on ${routerNames(matches)}, but ${routerNames(unchecked)} could not be checked and may use the same account id. Specify routerId, or retry when every connected router is reachable.`
        : `${what} was not found on any reachable router, and ${routerNames(unchecked)} could not be checked. Retry when it is reachable, or specify routerId.`,
      "unavailable",
    );
  }
  if (offered.length === 1) return offered[0]!;
  if (disabled.length > 1) throw ambiguous(disabled);
  if (disabled.length === 1) return disabled[0]!;
  throw new RouterTargetUnresolved(
    404,
    `${what} is not offered for ${selection.provider} by any connected router. Use selection to find pool and account ids and their routerId.`,
    "operation-rejected",
  );
}
