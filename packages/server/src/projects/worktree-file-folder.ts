import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { isLinkedWorktreeOf, resolveGitWorktree } from "../git/worktrees.js";
import type { Project } from "../supervisor/types.js";
import { isHomeFallbackProject } from "./catalog-projects.js";
import { physicalProjectPath } from "./launch-project.js";
import { decodeProjectId } from "./paths.js";
import {
  worktreeIdentityKey,
  worktreeOwnerPath,
} from "./project-worktree-links.js";
import type { ProjectScanner } from "./scanner.js";
import type { ListProjectsOptions } from "./worktree-project-folding.js";

/**
 * Files of linked git worktrees that no project scan has listed yet.
 *
 * A listed worktree is its own folder wherever files are granted, so nothing
 * here is asked about one. The others are proven on each request, by the
 * repository naming the worktree back (`isLinkedWorktreeOf`): a folder beside
 * a project, or one whose `.git` file only claims the repository, is not one.
 *
 * Contract: topics/project-paths.md § Files opened from a worktree's session.
 */

/** Whether a path is this folder or below it. */
function isPathInFolder(path: string, folder: string): boolean {
  const below = relative(folder, path);
  return below !== ".." && !below.startsWith(`..${sep}`) && !isAbsolute(below);
}

/** The folders of listed projects, to look an owner up in without reading any. */
export type ProjectRootIndex = ReadonlySet<string>;

/** Index project folders whose links the caller has already resolved. */
export function indexProjectRoots(
  resolvedPaths: readonly string[],
): ProjectRootIndex {
  return new Set(resolvedPaths.map((path) => worktreeIdentityKey(path)));
}

/**
 * The worktree folder that holds `path`, a resolved path, at the place one of
 * the projects has in the same repository, or null. Where projects nest, the
 * deepest folder holds it. A repository nested in the worktree belongs to it,
 * as it does to any project folder.
 */
export async function linkedWorktreeFolderHolding(
  path: string,
  projects: ProjectRootIndex,
): Promise<string | null> {
  if (projects.size === 0) return null;
  for (let at = path; ; ) {
    const tree = await resolveGitWorktree(at);
    if (!tree) return null;
    const { worktreeRoot, mainRoot } = tree;
    if (tree.isLinkedWorktree && mainRoot !== null)
      for (
        let folder = path;
        isPathInFolder(folder, worktreeRoot);
        folder = dirname(folder)
      ) {
        const owner = join(mainRoot, relative(worktreeRoot, folder));
        if (
          projects.has(worktreeIdentityKey(owner)) &&
          (await isLinkedWorktreeOf(owner, folder))
        )
          return folder;
        if (dirname(folder) === folder) break;
      }
    if (dirname(worktreeRoot) === worktreeRoot) return null;
    at = dirname(worktreeRoot);
  }
}

/**
 * Every folder of the listed projects, from a scanner's two lists. The list of
 * separate folders lacks a project known only by its worktrees' sessions, and
 * the other one names no worktree.
 */
export async function projectsAndWorktrees<T extends { path: string }>(
  list: (options?: ListProjectsOptions) => Promise<readonly T[]>,
): Promise<T[]> {
  const lists = await Promise.all([list(), list({ worktrees: "separate" })]);
  return [
    ...new Map(
      lists
        .flat()
        .map((project) => [worktreeIdentityKey(project.path), project]),
    ).values(),
  ];
}

type FileProjectSource = {
  getProject(
    ...lookup: Parameters<ProjectScanner["getProject"]>
  ): Promise<Pick<Project, "path"> | null>;
} & Pick<ProjectScanner, "listProjects"> &
  Partial<Pick<ProjectScanner, "readRetainedProjects">>;

/**
 * The folder whose files a request's project id names: a known project's, or a
 * linked worktree's of a listed project. Whether the reader may use that
 * folder was judged by the same id before this.
 *
 * An unlisted worktree must be named by its own path. Grants are judged by the
 * path as written, which a link could make lead anywhere.
 */
export async function findFileProject(
  scanner: FileProjectSource,
  projectId: UrlProjectId,
): Promise<Pick<Project, "path"> | null> {
  const project = await scanner.getProject(projectId, {
    allowStaleSnapshot: true,
  });
  if (project) return project;
  let path: string;
  try {
    path = decodeProjectId(projectId);
  } catch {
    return null;
  }
  // Settled by a few file lookups, before waiting for discovery.
  const owner = await worktreeOwnerPath(path).catch(() => null);
  if (owner === null || (await physicalProjectPath(path)) !== path) return null;
  const key = worktreeIdentityKey(owner);
  const ownerIn = (projects: readonly Project[]) =>
    projects.find(
      (candidate) =>
        !isHomeFallbackProject(candidate) &&
        [candidate.path, candidate.resolvedPath].some(
          (spelling) => spelling && worktreeIdentityKey(spelling) === key,
        ),
    );
  const known = await scanner.readRetainedProjects?.().catch(() => null);
  const listed =
    ownerIn(known?.projects ?? []) ?? ownerIn(await scanner.listProjects());
  return listed && (await isLinkedWorktreeOf(listed.path, path))
    ? { path }
    : null;
}
