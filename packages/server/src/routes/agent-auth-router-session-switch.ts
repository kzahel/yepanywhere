import { parseLegacyRouterAccountTarget } from "../services/session-router-account-target.js";
import type { Hono } from "hono";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import {
  SessionRouterSwitchError,
  prepareSessionRouterAccountSwitch,
  type SessionSwitchSupervisor,
} from "../services/session-router-account-switch.js";

/**
 * Move an existing session to a pool account or to Direct
 * (docs/tactical/185-switch-session-router-account.md). Lives under the
 * router namespace, which limited users are already denied.
 */
export function registerAgentAuthRouterSessionSwitchRoute(
  routes: Hono,
  router: AgentAuthRouter,
  getSupervisor: SessionSwitchSupervisor,
) {
  routes.post("/agent-auth-router/sessions/:sessionId/switch", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json().catch(() => null);
    const target = parseLegacyRouterAccountTarget(body);
    if (target === undefined)
      return c.json({ error: "Choose a pool account or Direct" }, 400);
    try {
      const execute = prepareSessionRouterAccountSwitch(
        router,
        getSupervisor,
        sessionId,
        target,
      );
      return c.json(await execute());
    } catch (error) {
      if (error instanceof SessionRouterSwitchError)
        return c.json({ error: error.message }, error.status);
      throw error;
    }
  });
}
