import { isUrlProjectId, type UrlProjectId } from "./projectId.js";

/** Where a handoff of a session starts, as its preview and launch report it. */
export interface SessionHandoffTarget {
  /** The project the successor is listed under. */
  projectId: UrlProjectId;
  /** The folder it runs in. */
  path: string;
  /**
   * The source's worktree, when that folder is gone. The successor then starts
   * in the main project, and nothing else can continue the source.
   */
  deletedWorktreePath?: string;
}

/** The `code` of a restart refused because its target is no longer the one shown. */
export const HANDOFF_TARGET_CHANGED = "handoff_target_changed";

export function isSessionHandoffTarget(
  value: unknown,
): value is SessionHandoffTarget {
  if (!value || typeof value !== "object") return false;
  const { projectId, path, deletedWorktreePath } = value as Record<
    string,
    unknown
  >;
  return (
    typeof projectId === "string" &&
    isUrlProjectId(projectId) &&
    typeof path === "string" &&
    (deletedWorktreePath === undefined ||
      typeof deletedWorktreePath === "string")
  );
}

export function isSameHandoffTarget(
  a: SessionHandoffTarget,
  b: SessionHandoffTarget,
): boolean {
  return (
    a.projectId === b.projectId &&
    a.path === b.path &&
    a.deletedWorktreePath === b.deletedWorktreePath
  );
}
