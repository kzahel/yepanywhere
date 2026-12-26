import type { SessionSandboxLevel, UrlProjectId } from "@yep-anywhere/shared";
import { decodeProjectId, encodeProjectId } from "../projects/paths.js";
import type { ProjectWorktreeLinks } from "../projects/project-worktree-links.js";

interface SavedProject {
  workingProjectId?: UrlProjectId;
  worktreePath?: string;
  sandboxLevel?: SessionSandboxLevel;
  sandboxProjectPath?: string;
}

/** The part of the metadata service that knows which worktree is whose. */
export interface WorktreeFiling {
  worktreeLinks?: Pick<ProjectWorktreeLinks, "owningProjectId">;
}

/**
 * The project of the folder a listed row was read from. Filing two worktrees
 * under one project does not make rows that share an id one session, so
 * whoever checks that compares this.
 */
export function folderProjectId<T extends string>(row: {
  projectId: T;
  worktreePath?: string;
}): T | UrlProjectId {
  return row.worktreePath === undefined
    ? row.projectId
    : encodeProjectId(row.worktreePath);
}

/** The project a folder's sessions are listed under: a worktree's is its owner. */
export function listedProjectId(
  filing: WorktreeFiling | undefined,
  projectId: UrlProjectId,
): UrlProjectId {
  return filing?.worktreeLinks?.owningProjectId(projectId) ?? projectId;
}

/**
 * The project a session is listed, counted and shared under. This never says
 * where the session runs or where its transcript is: `nativeProjectId` does.
 */
export function filedProjectId(
  filing: WorktreeFiling | undefined,
  saved: SavedProject | undefined,
  nativeProjectId: UrlProjectId,
): UrlProjectId {
  return listedProjectId(filing, saved?.workingProjectId ?? nativeProjectId);
}

/** The worktree folder a session runs in, when it is listed under another one. */
export function sessionWorktreePath(
  filing: WorktreeFiling | undefined,
  saved: SavedProject | undefined,
  nativeProjectId: UrlProjectId,
): string | undefined {
  const folder =
    saved?.worktreePath ??
    (listedProjectId(filing, nativeProjectId) === nativeProjectId
      ? undefined
      : decodeProjectId(nativeProjectId));
  return folder !== undefined &&
    encodeProjectId(folder) !== filedProjectId(filing, saved, nativeProjectId)
    ? folder
    : undefined;
}

/**
 * The project to save when a move clears it, meaning the transcript's own. A
 * sandboxed session is found through its saved project, because its transcript
 * lives in private state no project scan reads, so it keeps the project its
 * sandbox runs in.
 */
export function clearedWorkingProject(
  saved: SavedProject,
): UrlProjectId | undefined {
  return saved.sandboxLevel === "project-write" && saved.sandboxProjectPath
    ? encodeProjectId(saved.sandboxProjectPath)
    : undefined;
}

/**
 * The project to save with a sandbox record. A running process repeating its
 * own record (`keepsSavedProject`) knows only where it was launched, so a
 * project the session has since been moved to stays. An unsandboxed session
 * with a record but no saved project is under its transcript's.
 */
export function sandboxRecordProject(
  saved: SavedProject,
  record: { projectId: UrlProjectId; keepsSavedProject?: true },
): UrlProjectId | undefined {
  return record.keepsSavedProject &&
    (saved.workingProjectId || saved.sandboxLevel === "none")
    ? saved.workingProjectId
    : record.projectId;
}
