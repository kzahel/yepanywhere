import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { isLinkedWorktreeOf } from "../git/worktrees.js";
import {
  type ProjectWorktreeLinks,
  type WorktreeFoldPolicy,
  worktreeIdentityKey,
  worktreeOwnerPath,
} from "../projects/project-worktree-links.js";
import type { ProjectMetadataService } from "../metadata/ProjectMetadataService.js";
import { encodeProjectId } from "../projects/paths.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { ProjectCreationOwner } from "./project-creation.js";
import { isContainedOnDisk, isWithinRoot } from "./project-creation.js";

/**
 * The project an added folder belongs to when the folder is a linked git
 * worktree, or null when it is to be added as itself: any other folder, and a
 * worktree whose owning project this user may not have.
 *
 * Contract: topics/project-paths.md § Linked Git worktrees.
 */
export async function addedWorktreeOwner(
  worktreePath: string,
  options: {
    /** The limited user adding the folder; the superuser may add anything. */
    owner: ProjectCreationOwner | undefined;
    scanner: Pick<ProjectScanner, "listProjects">;
    mayFold: WorktreeFoldPolicy;
    /** Whether the owning folder is a project this limited user cannot take. */
    claimedByOther: (ownerPath: string) => Promise<boolean>;
  },
): Promise<string | null> {
  // A repository that cannot be read proves nothing: the folder is its own.
  const reported = await worktreeOwnerPath(worktreePath).catch(() => null);
  if (reported === null) return null;
  const { owner } = options;
  const ownerPath = owner
    ? await withinRootSpelling(owner.projectRoot, reported)
    : await listedSpelling(options.scanner, reported);
  if (!(await isLinkedWorktreeOf(ownerPath, worktreePath))) return null;
  if (
    owner &&
    (!isWithinRoot(owner.projectRoot, ownerPath) ||
      !(await isContainedOnDisk(owner.projectRoot, ownerPath)) ||
      (await options.claimedByOther(ownerPath)))
  )
    return null;
  return (await options.mayFold(worktreePath, ownerPath)) ? ownerPath : null;
}

/**
 * File an added worktree under its project and register that project, as one
 * step. Access rules are awaited first, and another request may take, hide or
 * list the project meanwhile, so everything is decided after they answer:
 *
 * - `refused`: this user may no longer have the project. No link is left.
 * - `separate`: the worktree does not belong under the project after all, so
 *   it is to be added as itself. No link is left.
 * - `filed`: linked. `registered` is undefined when another request listed or
 *   hid the project while this one waited: that change stands.
 */
export async function fileAddedWorktree<T>(options: {
  links: ProjectWorktreeLinks;
  metadata: ProjectMetadataService | undefined;
  worktreePath: string;
  /** The folder git names as the worktree's owner. */
  ownerPath: string;
  /** The project its sessions will be listed under. */
  projectPath: string;
  mayFold: WorktreeFoldPolicy;
  claimedByOther: () => boolean;
  /** Must register before it first awaits. */
  register: () => Promise<T>;
}): Promise<
  | { kind: "refused" }
  | { kind: "separate" }
  | { kind: "filed"; registered: T | undefined }
> {
  const { links, metadata, projectPath } = options;
  const projectId = encodeProjectId(projectPath);
  const listed = metadata?.getMetadata(projectId);
  const hidden = metadata?.isHiddenProjectPath(projectPath);
  const outcome: {
    kind: "refused" | "separate" | "filed";
    registration?: Promise<T>;
  } = { kind: "separate" };
  await links.record(
    options.worktreePath,
    options.ownerPath,
    options.mayFold,
    (filedUnder) => {
      if (filedUnder !== projectPath) return false;
      if (options.claimedByOther()) {
        outcome.kind = "refused";
        return false;
      }
      outcome.kind = "filed";
      if (
        metadata?.getMetadata(projectId) === listed &&
        metadata?.isHiddenProjectPath(projectPath) === hidden
      )
        outcome.registration = options.register();
      return true;
    },
  );
  const { kind, registration } = outcome;
  return kind === "filed" ? { kind, registered: await registration } : { kind };
}

/** Git names the folder's real path, while a project may be a link to it. */
async function listedSpelling(
  scanner: Pick<ProjectScanner, "listProjects">,
  ownerPath: string,
): Promise<string> {
  const key = worktreeIdentityKey(ownerPath);
  const projects = await scanner.listProjects();
  const listed =
    projects.find(({ path }) => worktreeIdentityKey(path) === key) ??
    projects.find(
      ({ resolvedPath }) =>
        resolvedPath !== undefined && worktreeIdentityKey(resolvedPath) === key,
    );
  return listed?.path ?? ownerPath;
}

/** The same folder as the user's configured root spells it. */
async function withinRootSpelling(
  projectRoot: string,
  ownerPath: string,
): Promise<string> {
  const root = await realpath(projectRoot).catch(() => projectRoot);
  const below = relative(root, ownerPath);
  return below === "" ||
    below === ".." ||
    below.startsWith(`..${sep}`) ||
    isAbsolute(below)
    ? ownerPath
    : join(projectRoot, below);
}
