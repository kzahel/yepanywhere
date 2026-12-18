import type { Context, Hono } from "hono";
import { z } from "zod";
import type { AgentAuthRouterDashboardRange } from "@yep-anywhere/shared/agent-auth-router";
import {
  type AgentAuthRouter,
  RouterUnavailable,
} from "../services/AgentAuthRouter.js";
import { isRouterId } from "../services/router-launch-selection.js";
import { readLimitedJsonObject } from "./limited-json-body.js";

const dashboardRange = z.enum(["2m", "10m", "1h", "24h", "30d"]);
const dashboardBody = z.strictObject({
  range: dashboardRange.optional(),
});

function parseRangeParam(
  value: string | undefined,
): AgentAuthRouterDashboardRange | null {
  if (value === undefined || value === "") return "1h";
  const parsed = dashboardRange.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function respondRouterError(c: Context, error: unknown): Response {
  if (error instanceof RouterUnavailable) {
    return c.json({ error: error.message, code: error.code }, 409);
  }
  throw error;
}

export function registerAgentAuthRouterDashboardRoutes(
  routes: Hono,
  router: AgentAuthRouter,
) {
  routes.post("/agent-auth-router/connections/:id/dashboard", async (c) => {
    const id = c.req.param("id");
    if (!id || !isRouterId(id)) {
      return c.json({ error: "Invalid router connection id" }, 400);
    }
    const input = await readLimitedJsonObject(c.req.raw, 64 * 1024).catch(
      () => undefined,
    );
    const parsed = dashboardBody.safeParse(input);
    if (!parsed.success) {
      return c.json({ error: "Invalid router dashboard request" }, 400);
    }
    const range: AgentAuthRouterDashboardRange = parsed.data.range ?? "1h";
    try {
      return c.json(await router.dashboard(range, id));
    } catch (error) {
      return respondRouterError(c, error);
    }
  });

  routes.get(
    "/agent-auth-router/connections/:id/dashboard/stream",
    async (c) => {
      const id = c.req.param("id");
      if (!id || !isRouterId(id)) {
        return c.json({ error: "Invalid router connection id" }, 400);
      }
      const range = parseRangeParam(c.req.query("range"));
      if (!range) {
        return c.json({ error: "Invalid router dashboard range" }, 400);
      }
      let result: Awaited<ReturnType<AgentAuthRouter["openDashboardStream"]>>;
      try {
        result = await router.openDashboardStream(range, id, c.req.raw.signal);
      } catch (error) {
        return respondRouterError(c, error);
      }
      if (!result.supported) {
        return c.json(
          {
            error: "Dashboard telemetry is not supported by this router",
            telemetrySupported: false,
          },
          404,
        );
      }
      return new Response(result.stream, {
        status: 200,
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-store",
          "X-Accel-Buffering": "no",
        },
      });
    },
  );
}
