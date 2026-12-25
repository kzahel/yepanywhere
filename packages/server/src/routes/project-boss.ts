import { isUrlProjectId } from "@yep-anywhere/shared";
import { type Context, Hono } from "hono";
import { CoreApiError } from "../core-api/errors.js";
import {
  ProjectBossError,
  type ProjectBossService,
} from "../services/ProjectBossService.js";

/**
 * Superuser routes; the limited-user policy refuses paths it does not list.
 * Contract: topics/project-boss.md.
 */
export function createProjectBossRoutes(bosses: ProjectBossService): Hono {
  const routes = new Hono();
  const refused = (c: Context, error: unknown) => {
    if (error instanceof ProjectBossError)
      return c.json({ error: error.message }, error.status);
    // For example, sessions are still being read after a server start.
    if (error instanceof CoreApiError)
      return c.json({ error: error.message }, error.status);
    throw error;
  };

  routes.get("/project-bosses", async (c) => c.json(await bosses.roster()));

  routes.put("/sessions/:sessionId/project-boss", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = (await c.req.json().catch(() => null)) as {
      role?: unknown;
      projectId?: unknown;
    } | null;
    try {
      if (body?.role === "boss") await bosses.makeBoss(sessionId);
      else if (
        body?.role === "member" &&
        typeof body.projectId === "string" &&
        isUrlProjectId(body.projectId)
      )
        await bosses.addMember(sessionId, body.projectId);
      else
        return c.json(
          { error: 'Expected {role:"boss"} or {role:"member",projectId}' },
          400,
        );
    } catch (error) {
      return refused(c, error);
    }
    return c.json(await bosses.roster());
  });

  routes.delete("/sessions/:sessionId/project-boss", async (c) => {
    try {
      await bosses.end(c.req.param("sessionId"));
    } catch (error) {
      return refused(c, error);
    }
    return c.json(await bosses.roster());
  });

  return routes;
}
