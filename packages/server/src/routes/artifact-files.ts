import type { ArtifactFilesResponse } from "@yep-anywhere/shared";
import { Hono } from "hono";
import type { ArtifactServer } from "../artifacts/ArtifactServer.js";
import {
  type ArtifactFilePolicy,
  findArtifactSources,
} from "../artifacts/artifactSources.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { findFileOwner } from "./file-owner.js";

/**
 * `GET /api/artifacts/files?url=<artifact link>`: the HTML file behind a live
 * grant and the sources it was built from, each with its owning project. The
 * grant is the caller's proof that the page may be named; every source must
 * pass the host's file-access policy on its own.
 */
export function createArtifactFilesRoutes(deps: {
  server: Pick<ArtifactServer, "resolveSourceUrl">;
  scanner: Pick<ProjectScanner, "listProjects">;
  policy: ArtifactFilePolicy;
}) {
  const routes = new Hono();
  routes.get("/artifacts/files", async (c) => {
    const url = c.req.query("url");
    if (!url || !URL.canParse(url))
      return c.json({ error: "Expected an artifact url" }, 400);
    const page = await deps.server.resolveSourceUrl(url);
    const [sources, projects] = await Promise.all([
      findArtifactSources(page, deps.policy),
      deps.scanner.listProjects(),
    ]);
    const response: ArtifactFilesResponse = {
      files: await Promise.all(
        [page, ...sources].map(async (path, index) => ({
          role: index === 0 ? ("page" as const) : ("source" as const),
          path,
          owner: await findFileOwner(path, path, projects, path),
        })),
      ),
    };
    return c.json(response);
  });
  return routes;
}
