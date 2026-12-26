import { getLogger } from "../logging/logger.js";
import { listedProjectId } from "../metadata/session-working-project.js";
import type { ProjectWorktreeLinks } from "../projects/project-worktree-links.js";
import type { ProjectAppStore } from "../projects/ProjectAppStore.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { findFileOwner } from "./file-owner.js";

/**
 * `work`, or null once `signal` aborts first. It leaves no listener behind, so
 * a signal that lives as long as the server does not collect them.
 */
async function unlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T | null> {
  let stop = () => {};
  const aborted = new Promise<null>((resolve) => {
    stop = () => resolve(null);
  });
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  try {
    return await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/**
 * Files published artifacts under their projects: the one the request named, or
 * else the one that owns the file.
 *
 * The association is kept, so finding an owner waits for discovery and takes
 * only a complete, confirmed list: a nested project not known yet must not lose
 * its artifact to an enclosing one. A file in a worktree goes to the project
 * the worktree is listed under. The response never waits for discovery. An
 * artifact made while discovery fails, or just before YA stops, stays unfiled.
 */
export function createArtifactAssociation(deps: {
  scanner: Pick<ProjectScanner, "getProject" | "listSettledProjects">;
  store: Pick<ProjectAppStore, "associate">;
  filing?: {
    worktreeLinks?: Pick<
      ProjectWorktreeLinks,
      "owningProjectId" | "worktreesOf"
    >;
  };
}) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  /** Associations still running; each removes itself. */
  const pending = new Set<Promise<void>>();

  function track(work: Promise<void>): Promise<void> {
    const tracked = work.finally(() => pending.delete(tracked));
    pending.add(tracked);
    return tracked;
  }

  async function associateNamed(path: string, projectId: string) {
    const named = await unlessAborted(
      deps.scanner.getProject(projectId),
      signal,
    );
    if (!named) return;
    const worktrees = deps.filing?.worktreeLinks?.worktreesOf(named.id) ?? [];
    const folders = [named.path, ...worktrees].map((folder) => ({
      id: named.id,
      path: folder,
    }));
    const owner = await findFileOwner(path, path, folders, path);
    if (!owner || signal.aborted) return;
    await deps.store.associate(
      listedProjectId(deps.filing, owner.projectId),
      path,
    );
  }

  async function associateOwner(path: string) {
    const createdAt = new Date();
    // Discovery itself belongs to the scanner and is not stopped here.
    const settled = await unlessAborted(
      deps.scanner.listSettledProjects(),
      signal,
    );
    if (!settled?.complete) return;
    const owner = await findFileOwner(path, path, settled.projects, path);
    if (!owner || signal.aborted) return;
    await deps.store.associate(
      listedProjectId(deps.filing, owner.projectId),
      path,
      undefined,
      createdAt,
    );
  }

  return {
    /** Resolves once a named project has the artifact, else at once. */
    async associate(path: string, projectId?: string): Promise<void> {
      if (signal.aborted) return;
      if (projectId) return track(associateNamed(path, projectId));
      void track(associateOwner(path)).catch((error: unknown) =>
        getLogger().warn(
          { event: "artifact_owner_association_failed", err: error },
          "ARTIFACTS: could not file an artifact under its project",
        ),
      );
    },
    /** Stop looking for owners and let a write already started finish. */
    async dispose(): Promise<void> {
      lifetime.abort();
      await Promise.allSettled(pending);
    },
  };
}
