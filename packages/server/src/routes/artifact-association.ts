import { getLogger } from "../logging/logger.js";
import type { ProjectAppStore } from "../projects/ProjectAppStore.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { findFileOwner } from "./file-owner.js";

/**
 * Files published artifacts under their projects: the one the request named, or
 * else the one that owns the file.
 *
 * The association is kept, so finding an owner waits for discovery and takes
 * only a complete, confirmed list: a nested project not known yet must not lose
 * its artifact to an enclosing one. The response does not wait for that. An
 * artifact made while discovery fails, or just before YA stops, stays unfiled.
 */
export function createArtifactAssociation(deps: {
  scanner: Pick<
    ProjectScanner,
    "getProject" | "listSettledProjects" | "readRetainedProjects"
  >;
  store: Pick<ProjectAppStore, "associate">;
}) {
  const lifetime = new AbortController();
  const stopped = new Promise<null>((resolve) =>
    lifetime.signal.addEventListener("abort", () => resolve(null), {
      once: true,
    }),
  );
  /** Owner lookups still running; each removes itself. */
  const pending = new Set<Promise<void>>();

  async function associateOwner(path: string, createdAt: Date): Promise<void> {
    // Discovery itself belongs to the scanner and is not stopped here.
    const settled = await Promise.race([
      deps.scanner.listSettledProjects(),
      stopped,
    ]);
    if (!settled?.complete) return;
    const owner = await findFileOwner(path, path, settled.projects, path);
    if (!owner || lifetime.signal.aborted) return;
    await deps.store.associate(owner.projectId, path, undefined, createdAt);
  }

  async function associate(path: string, projectId?: string): Promise<void> {
    if (projectId) {
      const named = await deps.scanner.getProject(projectId);
      const owner = named && (await findFileOwner(path, path, [named], path));
      if (owner) await deps.store.associate(owner.projectId, path);
      return;
    }
    if (lifetime.signal.aborted) return;
    const work = associateOwner(path, new Date())
      .catch((error: unknown) =>
        getLogger().warn(
          { event: "artifact_owner_association_failed", err: error },
          "ARTIFACTS: could not file an artifact under its project",
        ),
      )
      .finally(() => pending.delete(work));
    pending.add(work);
    const known = await deps.scanner.readRetainedProjects();
    if (known.complete && !known.refreshing) await work;
  }

  return {
    associate,
    /** Stop looking for owners and let a write already started finish. */
    async dispose(): Promise<void> {
      lifetime.abort();
      await Promise.all(pending);
    },
  };
}
