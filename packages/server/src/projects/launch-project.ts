import { realpath } from "node:fs/promises";
import type { UrlProjectId } from "@yep-anywhere/shared";
import type { ProjectMetadata } from "../metadata/ProjectMetadataService.js";
import type { Project } from "../supervisor/types.js";
import {
  canonicalizeProjectPath,
  encodeProjectId,
  getProjectIdentityKey,
  isDetachedProjectPath,
  isProjectFolder,
} from "./paths.js";

/** Projects that must stay the selected path rather than the folder it names. */
export interface SelectedProjectPolicy {
  namesProject(projectId: UrlProjectId, projectPath: string): boolean;
}

/**
 * The folder a selected path names now, or the path itself when that cannot
 * be established.
 *
 * A symbolic link is a way to reach a folder, not a project: a process
 * started through one runs in the folder it names, Claude records that
 * folder, and a link retargeted later would otherwise send the same
 * conversation to different files. Resolving once, when new work starts,
 * keeps the project, the provider's record and every later resume on one
 * folder.
 *
 * Windows is left alone: its processes keep the path they were given, and
 * resolving there rewrites mapped and `subst` drives to network paths.
 */
export async function physicalProjectPath(selected: string): Promise<string> {
  if (process.platform === "win32") return selected;
  try {
    return await realpath(selected);
  } catch {
    // A missing or unreadable folder is refused by the launch, not here.
    return selected;
  }
}

/**
 * The project and working folder of a new session.
 *
 * A launch that names another project for its working folder is an overlay
 * the caller chose, and a project a limited user's access names must stay
 * that project; both keep what was selected.
 */
export async function launchProject(
  selected: string,
  options?: { projectId?: UrlProjectId },
  policy?: SelectedProjectPolicy,
): Promise<{ projectPath: string; projectId: UrlProjectId }> {
  const selectedId = encodeProjectId(selected);
  const projectId = options?.projectId ?? selectedId;
  const kept = { projectPath: selected, projectId };
  if (projectId !== selectedId || policy?.namesProject(projectId, selected))
    return kept;
  const projectPath = await physicalProjectPath(selected);
  return getProjectIdentityKey(projectPath) === getProjectIdentityKey(selected)
    ? kept
    : { projectPath, projectId: encodeProjectId(projectPath) };
}

/**
 * Attach metadata-owned fields (`ownerUsername`, `displayPath`) and resolved
 * physical paths (`resolvedPath`, when `project.path` is a symlink) in one
 * pass over a finished project list.
 */
export async function enrichProjectPaths(
  projects: Project[],
  projectMetadataService?: {
    getAllProjects(): Record<string, ProjectMetadata>;
  } | null,
): Promise<void> {
  if (projectMetadataService) {
    const ownerByIdentity = new Map<string, string>();
    const displayPathByIdentity = new Map<string, string>();
    for (const metadata of Object.values(
      projectMetadataService.getAllProjects(),
    )) {
      const identity = getProjectIdentityKey(
        canonicalizeProjectPath(metadata.path),
      );
      if (metadata.ownerUsername)
        ownerByIdentity.set(identity, metadata.ownerUsername);
      if (metadata.displayPath)
        displayPathByIdentity.set(identity, metadata.displayPath);
    }
    for (const project of projects) {
      const identity = getProjectIdentityKey(project.path);
      const owner = ownerByIdentity.get(identity);
      if (owner) project.ownerUsername = owner;
      const displayPath = displayPathByIdentity.get(identity);
      if (displayPath) project.displayPath = displayPath;
    }
  }

  await Promise.all(
    projects.map(async (project) => {
      const resolved = await physicalProjectPath(project.path);
      if (
        getProjectIdentityKey(resolved) !== getProjectIdentityKey(project.path)
      ) {
        project.resolvedPath = resolved;
      }
    }),
  );
}

/** A detached launch can recreate its directory after project lookup. */
export async function isLaunchablePath(projectPath: string): Promise<boolean> {
  return (
    isDetachedProjectPath(projectPath) || (await isProjectFolder(projectPath))
  );
}

/**
 * The refusal for continuing work whose folder is gone. A session never
 * moves to another folder by itself (a deleted Claude worktree is resolved to
 * its saved project before this), and its saved history stays readable.
 */
export async function missingProjectFolder(
  projectPath: string,
): Promise<{ error: string; reason: "project-folder-missing" } | undefined> {
  if (await isLaunchablePath(projectPath)) return undefined;
  return {
    error: `This session's folder no longer exists: ${projectPath}. Its history is still available. Restore the folder to continue here.`,
    reason: "project-folder-missing",
  };
}
