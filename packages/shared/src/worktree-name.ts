/**
 * The worktree's own folder name. A project below the repository root has the
 * same trailing folders in every worktree, so those say nothing about which.
 */
export function worktreeFolderName(
  worktreePath: string,
  projectPath: string | undefined,
): string {
  // A drive or a share. Elsewhere a backslash belongs to a folder's name.
  const windows = /^(?:[a-z]:[\\/]|\\\\)/i.test(worktreePath);
  const folders = (path: string) =>
    path.split(windows ? /[\\/]/ : "/").filter(Boolean);
  // Windows folder names differ in case without naming another folder.
  const name = (folder: string | undefined) =>
    windows ? folder?.toLowerCase() : folder;
  const worktree = folders(worktreePath);
  const project = folders(projectPath ?? "");
  while (
    worktree.length > 1 &&
    name(worktree.at(-1)) === name(project.at(-1))
  ) {
    worktree.pop();
    project.pop();
  }
  return worktree.at(-1) ?? worktreePath;
}
