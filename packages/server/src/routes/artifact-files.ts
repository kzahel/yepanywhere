import type { ArtifactFilesResponse } from "@yep-anywhere/shared";
import { Hono } from "hono";
import type { ArtifactServer } from "../artifacts/ArtifactServer.js";
import {
  type ArtifactFilePolicy,
  findArtifactSources,
} from "../artifacts/artifactSources.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { findKnownFileOwners } from "./file-owner.js";

/**
 * `GET /api/artifacts/files?url=<artifact link>`: the HTML file behind a live
 * grant and the sources it was built from, each with its owning project. The
 * grant is the caller's proof that the page may be named; every source must
 * pass the host's file-access policy on its own.
 */
export function createArtifactFilesRoutes(deps: {
  server: Pick<ArtifactServer, "resolveSourceUrl">;
  scanner: Pick<ProjectScanner, "listProjects" | "readRetainedProjects">;
  policy: ArtifactFilePolicy;
}) {
  const routes = new Hono();
  routes.get("/artifacts/files", async (c) => {
    const url = c.req.query("url");
    if (!url || !URL.canParse(url))
      return c.json({ error: "Expected an artifact url" }, 400);
    const page = await deps.server.resolveSourceUrl(url);
    const paths = [page, ...(await findArtifactSources(page, deps.policy))];
    const owners = await findKnownFileOwners(
      deps.scanner,
      paths.map((path) => ({ written: path, resolved: path })),
    );
    const response: ArtifactFilesResponse = {
      files: paths.map((path, index) => ({
        role: index === 0 ? ("page" as const) : ("source" as const),
        path,
        owner: owners[index] ?? null,
      })),
    };
    return c.json(response);
  });
  return routes;
}
