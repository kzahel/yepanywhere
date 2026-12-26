import type { Hono } from "hono";
import type { ArtifactServer } from "../artifacts/ArtifactServer.js";

export function registerArtifactGrantCheck(
  routes: Hono,
  server: ArtifactServer,
) {
  routes.get("/artifacts/grants/:token", async (c) => {
    const valid =
      server.available && (await server.hasGrant(c.req.param("token")));
    return c.json({ valid });
  });
}
