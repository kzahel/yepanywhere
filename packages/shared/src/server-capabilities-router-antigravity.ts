import { CAPABILITY_ID_ALLOCATIONS } from "./capability-ids.js";
import type { ServerCapabilityDefinition } from "./server-capability-definition.js";

export const ANTIGRAVITY_ROUTER_SERVER_CAPABILITIES = {
  agentAuthRouterAntigravity: {
    id: CAPABILITY_ID_ALLOCATIONS.agentAuthRouterAntigravity.id,
    name: "agent-auth-router-antigravity",
    kind: "permanent",
    area: "sessions",
    introducedIn: "0.13.1",
    advertisement: {
      kind: "optional-bit",
      index: CAPABILITY_ID_ALLOCATIONS.agentAuthRouterAntigravity.id,
    },
    description:
      "Per-session Agent Auth Router pool discovery and launch routing for Antigravity sessions using a session-scoped loopback bridge.",
    clientFallback:
      "Keep Antigravity direct-only on older servers; omit router discovery and router launch fields for Antigravity.",
    serverContract: {
      routes: ["POST /api/agent-auth-router/selection"],
      requestFields: [
        "provider",
        "routerAccountId",
        "routerPoolId",
        "routerPolicy",
      ],
      responseFields: ["pools", "accounts"],
    },
    lifecycle: {
      kind: "permanent",
      reason: "Optional local or hosted router integration for Antigravity.",
    },
  },
  agentAuthRouterAntigravitySessionSwitch: {
    id: CAPABILITY_ID_ALLOCATIONS.agentAuthRouterAntigravitySessionSwitch.id,
    name: "agent-auth-router-antigravity-session-switch",
    kind: "permanent",
    area: "sessions",
    introducedIn: "0.15.2",
    advertisement: {
      kind: "optional-bit",
      index:
        CAPABILITY_ID_ALLOCATIONS.agentAuthRouterAntigravitySessionSwitch.id,
    },
    description:
      "Switch a routed Antigravity session to another Agent Auth Router account in the shared routed conversation store.",
    clientFallback:
      "Keep the Account pane read-only for routed Antigravity sessions on older servers.",
    serverContract: {
      routes: ["POST /api/agent-auth-router/sessions/:sessionId/switch"],
      routeModules: [
        "packages/server/src/routes/agent-auth-router-session-switch.ts",
      ],
    },
    lifecycle: {
      kind: "permanent",
      reason: "Account switching depends on the optional router integration.",
    },
  },
} as const satisfies Record<string, ServerCapabilityDefinition>;
