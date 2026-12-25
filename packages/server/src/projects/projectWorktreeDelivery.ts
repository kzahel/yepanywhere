import type {
  GitWorktreeCoverage,
  GitWorktreeSnapshotEvent,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import {
  diffDirectories,
  diffFiles,
  projectWorktreeEndpoints,
  projectWorktreeProjection,
  type ProjectWorktreeProjectionLimits,
} from "./projectWorktreeProjection.js";
import type { ProjectState } from "./projectWorktreeSubscriptionState.js";

export function createWorktreeSnapshot(
  state: ProjectState,
  coverage: GitWorktreeCoverage,
  limits: ProjectWorktreeProjectionLimits,
): GitWorktreeSnapshotEvent {
  const projection = projectWorktreeProjection(
    state.inventory,
    coverage,
    limits,
  );
  const endpoints = projectWorktreeEndpoints(state.inventory);
  return {
    type: "git-worktree-snapshot",
    generation: { epoch: state.epoch, sequence: state.sequence },
    coverage,
    ...endpoints,
    files: [...projection.files.values()],
    ...(projection.directories
      ? { directories: [...projection.directories.values()] }
      : {}),
    truncated: projection.truncated,
    ...(projection.totalFiles === null
      ? {}
      : { totalFiles: projection.totalFiles }),
    timestamp: new Date().toISOString(),
  };
}

export function emitWorktreeDelta(
  state: ProjectState,
  pendingPaths: ReadonlySet<string>,
  limits: ProjectWorktreeProjectionLimits,
): void {
  const endpoints = projectWorktreeEndpoints(state.inventory);
  for (const subscriber of state.subscribers.values()) {
    if (!subscriber.ready) continue;
    const projection = projectWorktreeProjection(
      state.inventory,
      subscriber.coverage,
      limits,
    );
    const { changes } = diffFiles(
      subscriber.projectedFiles,
      projection.files,
      pendingPaths,
    );
    const { directoryChanges } = diffDirectories(
      subscriber.projectedDirectories,
      projection.directories ?? undefined,
    );
    subscriber.projectedFiles = projection.files;
    subscriber.projectedDirectories = projection.directories;
    try {
      subscriber.listener({
        type: "git-worktree-delta",
        generation: { epoch: state.epoch, sequence: state.sequence },
        ...endpoints,
        changes,
        ...(projection.directories || directoryChanges.length > 0
          ? { directoryChanges }
          : {}),
        truncated: projection.truncated,
        totalFiles: projection.totalFiles,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      getLogger().warn(
        { error, projectId: state.projectId },
        "WORKTREE_WATCH: subscriber failed",
      );
    }
  }
}
