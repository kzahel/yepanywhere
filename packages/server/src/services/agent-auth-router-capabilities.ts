/** What a session asks of a router, checked against what its AAR advertises. */
import type { AgentAuthRouterSessionSize } from "@yep-anywhere/shared";
import type { RouterInfo } from "./agent-auth-router-connection.js";
import { RouterUnavailable } from "./agent-auth-router-control.js";

/** AAR supports Antigravity control plane (grants, pools, catalog, quotas). */
export const ANTIGRAVITY_CONTROL = "antigravity-control-v1";
/** AAR tracks Codex credits and admits pool sessions that allow them. */
export const CREDITS = "credits-v1";
/** AAR accepts a fresh pool admission's capacity hint (`sessionSize`). */
export const SESSION_SIZE = "session-size-v1";

/** Refuse a session whose router is too old for something it needs. */
export function assertRouterSupports(
  info: RouterInfo,
  needs: {
    provider?: string;
    pool?: boolean;
    serviceTier?: string;
    allowCredits?: boolean;
    sessionSize?: AgentAuthRouterSessionSize;
  },
): void {
  const required: [needed: boolean, capability: string, purpose: string][] = [
    [
      needs.provider === "antigravity",
      ANTIGRAVITY_CONTROL,
      "route Antigravity sessions",
    ],
    [needs.pool === true, "pools-v1", "use pools"],
    [!!needs.serviceTier, "service-tiers-v1", "select a speed tier"],
    [needs.allowCredits === true, CREDITS, "allow Codex credits"],
    [!!needs.sessionSize, SESSION_SIZE, "use session size hints"],
  ];
  for (const [needed, capability, purpose] of required)
    if (needed && !info.capabilities.includes(capability))
      throw new RouterUnavailable(
        409,
        `Update AAR to ${purpose}.`,
        "unsupported",
      );
}
