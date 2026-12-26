import { getLogger } from "../logging/logger.js";
import type { ProjectAppStore } from "../projects/ProjectAppStore.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { findFileOwner } from "./file-owner.js";

/**
 * File a published artifact under its project: the one the request named, or
 * else the one that owns the file.
 *
 * The association is kept, so finding an owner waits for discovery: a nested
 * project not known yet must not lose its artifact to an enclosing one. The
 * response does not wait for that; an artifact made just before YA stops may
 * then stay unfiled.
 */
export function createArtifactAssociation(deps: {
  scanner: Pick<
    ProjectScanner,
    "getProject" | "listProjects" | "readRetainedProjects"
  >;
  store: Pick<ProjectAppStore, "associate">;
}) {
  return async (path: string, projectId?: string): Promise<void> => {
    if (projectId) {
      const named = await deps.scanner.getProject(projectId);
      const owner = named && (await findFileOwner(path, path, [named], path));
      if (owner) await deps.store.associate(owner.projectId, path);
      return;
    }
    const createdAt = new Date();
    const associate = async () => {
      const projects = await deps.scanner.listProjects();
      const owner = await findFileOwner(path, path, projects, path);
      if (owner)
        await deps.store.associate(owner.projectId, path, undefined, createdAt);
    };
    const known = await deps.scanner.readRetainedProjects();
    if (known.complete && !known.refreshing) return associate();
    void associate().catch((error: unknown) =>
      getLogger().warn(
        { event: "artifact_owner_association_failed", err: error },
        "ARTIFACTS: could not file an artifact under its project",
      ),
    );
  };
}
