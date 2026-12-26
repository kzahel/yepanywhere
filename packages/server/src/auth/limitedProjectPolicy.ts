import { higherAccessLevel, projectAccessLevel } from "@yep-anywhere/shared";
import type { ProjectMetadataService } from "../metadata/ProjectMetadataService.js";
import type { SelectedProjectPolicy } from "../projects/launch-project.js";
import { encodeProjectId } from "../projects/paths.js";
import type { WorktreeFoldPolicy } from "../projects/project-worktree-links.js";
import type { LimitedUsersService } from "./LimitedUsersService.js";

/**
 * A limited user's ownership and grants name a project by its selected path,
 * so a project one of them owns or may reach keeps that path: a session
 * moved to the folder's real path would leave the project they were given.
 * Without the user list only ownership is known.
 */
export function limitedProjectPolicy(
  users: Pick<LimitedUsersService, "list"> | undefined,
  projects: Pick<ProjectMetadataService, "getProjectOwner"> | undefined,
): SelectedProjectPolicy {
  return {
    namesProject: (projectId, projectPath) =>
      Boolean(projects?.getProjectOwner(projectPath)) ||
      (users?.list() ?? []).some(
        (user) => projectAccessLevel(user, projectId) !== "none",
      ),
  };
}

/**
 * Whether a worktree's sessions may be filed under the owning project.
 *
 * Filing moves who can reach them. It must never hand a limited user sessions
 * from outside their project directory, nor take a folder away from a user
 * whose access names it.
 */
export function worktreeFoldPolicy(options: {
  users: Pick<LimitedUsersService, "list"> | undefined;
  projects: Pick<ProjectMetadataService, "getProjectOwner"> | undefined;
  isContained: (root: string, path: string) => Promise<boolean>;
}): WorktreeFoldPolicy {
  return async (worktreePath, ownerPath) => {
    const users = options.users?.list() ?? [];
    const folderOwner = options.projects?.getProjectOwner(worktreePath);
    const projectOwner = options.projects?.getProjectOwner(ownerPath);
    if (folderOwner && folderOwner !== projectOwner) return false;
    if (projectOwner && !folderOwner) {
      const root = users.find(
        ({ username }) => username === projectOwner,
      )?.projectRoot;
      if (!root || !(await options.isContained(root, worktreePath)))
        return false;
    }
    const worktreeId = encodeProjectId(worktreePath);
    const ownerId = encodeProjectId(ownerPath);
    return users.every((user) => {
      const kept = projectAccessLevel(user, ownerId);
      return (
        higherAccessLevel(kept, projectAccessLevel(user, worktreeId)) === kept
      );
    });
  };
}
