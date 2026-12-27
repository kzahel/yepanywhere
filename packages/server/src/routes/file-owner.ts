import type { FileOwnerProject, FileOwnerResponse } from "@yep-anywhere/shared";
import { realpath } from "node:fs/promises";
import { relative, resolve, sep } from "node:path";
import { Hono } from "hono";
import { PRINCIPAL_VARIABLE, type Principal } from "../auth/principal.js";
import type { Project } from "../supervisor/types.js";
import { encodeProjectId } from "../projects/paths.js";
import type { ProjectScanner } from "../projects/scanner.js";
import {
  type HiddenProjects,
  indexProjectRoots,
  linkedWorktreeFolderHolding,
  type ProjectRootIndex,
  projectsAndWorktrees,
} from "../projects/worktree-file-folder.js";
import { expandHomePath } from "../utils/expandHomePath.js";
import {
  createLocalResourcePathPolicy,
  isPathInsideDirectory,
} from "./local-resource-policy.js";
import { resolveProjectPath } from "./projectParam.js";

export interface FileOwnerRoutesDeps {
  scanner: ProjectScanner;
  /** The host file-access allow-set; without it every lookup is refused. */
  allowedPaths?: string[] | (() => string[]);
  includeProjects?: () => boolean;
}

/** A project, with its folder's links resolved when many files share the work. */
interface OwningProject extends Pick<Project, "id" | "path"> {
  /** Null when the folder could not be resolved; absent when not tried. */
  realRoot?: string | null;
}

interface OwnerCandidate {
  project: Pick<Project, "id" | "path">;
  /** Length of the root spelling that matched; the deepest root wins. */
  depth: number;
  relativePath: string;
}

function resolveRoot(path: string): Promise<string | null> {
  return realpath(path).catch(() => null);
}

/**
 * Pick the project that owns `file`, from its written spelling and its
 * resolved one. A project root reached through a symlink (`~/ya` for
 * `/local/.../yepanywhere`) matches on the resolved spelling. The deepest root
 * wins so a nested project claims its own files; on equal depth the project
 * the request came from wins, then the lexically first path, so the answer
 * never depends on scan order.
 */
export async function findFileOwner(
  written: string,
  resolvedFile: string,
  projects: readonly OwningProject[],
  currentProjectPath: string,
): Promise<FileOwnerProject | null> {
  const lexicalFile = resolve(written);
  const candidates: OwnerCandidate[] = [];
  for (const project of projects) {
    const lexicalRoot = resolve(project.path);
    if (isPathInsideDirectory(lexicalFile, lexicalRoot)) {
      candidates.push({
        project,
        depth: lexicalRoot.length,
        relativePath: relative(lexicalRoot, lexicalFile),
      });
      continue;
    }
    const realRoot =
      project.realRoot === undefined
        ? await resolveRoot(project.path)
        : project.realRoot;
    if (realRoot !== null && isPathInsideDirectory(resolvedFile, realRoot)) {
      candidates.push({
        project,
        depth: realRoot.length,
        relativePath: relative(realRoot, resolvedFile),
      });
    }
  }
  const current = resolve(currentProjectPath);
  candidates.sort(
    (left, right) =>
      right.depth - left.depth ||
      Number(resolve(right.project.path) === current) -
        Number(resolve(left.project.path) === current) ||
      left.project.path.localeCompare(right.project.path),
  );
  const owner = candidates[0];
  if (!owner) return null;
  return {
    projectId: owner.project.id,
    projectPath: owner.project.path,
    relativePath: owner.relativePath.split(sep).join("/"),
  };
}

/**
 * `findFileOwner`, but a file in a linked worktree of these projects belongs
 * to the worktree even when none of them is it: its project has other bytes
 * under the same relative path, or none. A worktree hidden as a project of its
 * own is never named.
 */
async function findFolderOwner(
  written: string,
  resolvedFile: string,
  projects: readonly OwningProject[],
  roots: ProjectRootIndex,
  hiding: HiddenProjects,
  currentProjectPath: string,
): Promise<FileOwnerProject | null> {
  const owner = await findFileOwner(
    written,
    resolvedFile,
    projects,
    currentProjectPath,
  );
  const worktree = await linkedWorktreeFolderHolding(
    resolvedFile,
    roots,
    hiding,
  );
  // An owner below the worktree's folder, or the listed worktree itself.
  if (
    worktree === null ||
    (owner &&
      isInOrAt(await realpath(owner.projectPath).catch(() => ""), worktree))
  )
    return owner;
  return {
    projectId: encodeProjectId(worktree),
    projectPath: worktree,
    relativePath: relative(worktree, resolvedFile).split(sep).join("/"),
  };
}

function isInOrAt(path: string, folder: string): boolean {
  return path === folder || isPathInsideDirectory(path, folder);
}

/**
 * `findFileOwner` for several files, each by its written and resolved path,
 * from the projects already known. It waits for complete discovery only when
 * they leave a file unowned while their list is incomplete, and then answers
 * for every file from that one list. Without the wait, a project not discovered
 * yet can leave its file with an enclosing known project, so the answer is for
 * showing, not for keeping. A worktree's files are its own, not its project's,
 * also before discovery lists it.
 */
export async function findKnownFileOwners(
  scanner: Pick<ProjectScanner, "listProjects" | "readRetainedProjects"> &
    HiddenProjects,
  files: readonly { written: string; resolved: string }[],
  currentProjectPath?: string,
): Promise<(FileOwnerProject | null)[]> {
  const ownersIn = async (
    projects: readonly Pick<Project, "id" | "path">[],
  ) => {
    const resolved = await Promise.all(
      projects.map(async ({ id, path }) => ({
        id,
        path,
        realRoot: await resolveRoot(path),
      })),
    );
    const roots = indexProjectRoots(
      resolved.flatMap(({ path, realRoot }) => [path, realRoot ?? path]),
    );
    return Promise.all(
      files.map((file) =>
        findFolderOwner(
          file.written,
          file.resolved,
          resolved,
          roots,
          scanner,
          currentProjectPath ?? file.written,
        ),
      ),
    );
  };
  let complete = true;
  const retained = await projectsAndWorktrees(async (options) => {
    const view = await scanner.readRetainedProjects(options);
    complete &&= view.complete && !view.refreshError;
    return view.projects;
  });
  const known = await ownersIn(retained);
  if (complete || known.every((owner) => owner !== null)) return known;
  return ownersIn(
    await projectsAndWorktrees((options) => scanner.listProjects(options)),
  );
}

/**
 * `GET /api/projects/:projectId/file-owner?path=<absolute or ~/ path>`.
 * The project in the URL only authorizes the request. Naming a host path is
 * superuser-only, like every other absolute-path read, and the file must pass
 * the same allow-set check as the file endpoint; a missing or disallowed file
 * is an error, never a guessed owner.
 */
export function createFileOwnerRoutes(deps: FileOwnerRoutesDeps) {
  const routes = new Hono<{
    Variables: Record<typeof PRINCIPAL_VARIABLE, Principal>;
  }>();
  const pathPolicy =
    deps.allowedPaths !== undefined
      ? createLocalResourcePathPolicy({
          allowedPaths: deps.allowedPaths,
          scanner: deps.scanner,
          includeProjects: deps.includeProjects,
        })
      : undefined;

  routes.get("/:projectId/file-owner", async (c) => {
    const projectPath = await resolveProjectPath(c, deps.scanner);
    if (typeof projectPath !== "string") return projectPath;
    const principal = c.get(PRINCIPAL_VARIABLE) as Principal | undefined;
    if (principal && principal.kind !== "superuser") {
      return c.json({ error: "Superuser required" }, 403);
    }
    if (!pathPolicy) {
      return c.json({ error: "No file-access policy is configured" }, 403);
    }
    const requested = c.req.query("path");
    if (!requested) return c.json({ error: "path is required" }, 400);
    const written = expandHomePath(requested);
    const allowed = await pathPolicy.resolveAllowedFilePath(written);
    if (!allowed.ok) return c.json({ error: allowed.error }, allowed.status);
    const [owner = null] = await findKnownFileOwners(
      deps.scanner,
      [{ written, resolved: allowed.file.resolvedPath }],
      projectPath,
    );
    return c.json({ owner } satisfies FileOwnerResponse);
  });

  return routes;
}
