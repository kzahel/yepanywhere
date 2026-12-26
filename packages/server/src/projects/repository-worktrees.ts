import { basename, posix, win32 } from "node:path";
import type { GitWorktreeSummary } from "@yep-anywhere/shared";
import { listLinkedWorktrees, resolveGitWorktree } from "../git/worktrees.js";
import {
  canonicalizeProjectPath,
  encodeProjectId,
  isSameFolderPath,
} from "./paths.js";
import {
  type FileProjectSource,
  findListedProject,
  isOpenWorktreeOf,
} from "./worktree-file-folder.js";

/**
 * The working trees of a project's repository that Source Control can open,
 * main first and the linked ones by path; empty when there is only one. For a
 * project below the repository root each entry is the same subfolder of its
 * tree, so a tree without that folder is left out.
 *
 * Read from the repository's files, never by running `git`. An entry passes the
 * check a request naming its id does (`findFileProject`), so none leads to a
 * refusal. That says nothing about the reader: filter the list by access. The
 * inspected folder's entry has its path as given.
 *
 * Contract: topics/source-control.md § Worktree switcher.
 */
export async function listRepositoryWorktrees(
  scanner: Pick<
    FileProjectSource,
    "isHiddenProjectPath" | "listProjects" | "readRetainedProjects"
  >,
  projectPath: string,
): Promise<GitWorktreeSummary[]> {
  const here = await resolveGitWorktree(projectPath);
  if (!here || here.mainRoot === null || here.ownerPath === null) return [];
  const { mainRoot, relativeSubpath } = here;
  const linked = await listLinkedWorktrees(projectPath);
  if (linked.length === 0) return [];

  const inspected = {
    projectId: encodeProjectId(projectPath),
    path: projectPath,
  };
  let main = { ...inspected, branch: here.branch };
  if (here.isLinkedWorktree) {
    const owner = await findListedProject(scanner, here.ownerPath);
    const tree = owner && (await resolveGitWorktree(owner.path));
    if (!tree) return [];
    main = { projectId: owner.id, path: owner.path, branch: tree.branch };
  }

  const entries = await Promise.all(
    linked.map(async (tree): Promise<GitWorktreeSummary | null> => {
      const path = folderInWorktree(tree.path, relativeSubpath);
      if (!(await isOpenWorktreeOf(scanner, main.path, path))) return null;
      return {
        ...(isSameFolderPath(tree.path, here.worktreeRoot)
          ? inspected
          : { projectId: encodeProjectId(path), path }),
        name: basename(tree.path),
        branch: tree.branch,
        isMain: false,
      };
    }),
  );
  const worktrees = entries.filter((entry) => entry !== null);
  return worktrees.length === 0
    ? []
    : [{ ...main, name: basename(mainRoot), isMain: true }, ...worktrees];
}

/**
 * A project's place in a worktree, spelled as discovery spells it. Grants and
 * project ids compare that spelling, which on Windows has no backslashes.
 */
export function folderInWorktree(
  worktreeRoot: string,
  subpath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const { join } = platform === "win32" ? win32 : posix;
  return canonicalizeProjectPath(join(worktreeRoot, subpath), platform);
}
