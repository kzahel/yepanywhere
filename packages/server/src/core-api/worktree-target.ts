import { isAbsolute, resolve } from "node:path";
import { isLinkedWorktreeOf } from "../git/worktrees.js";
import { physicalProjectPath } from "../projects/launch-project.js";
import { canonicalizeProjectPath } from "../projects/paths.js";
import type { WorktreeFoldPolicy } from "../projects/project-worktree-links.js";
import type { AuthorizeSessionCreation } from "../sessions/session-creation-authority.js";
import { CoreApiError } from "./errors.js";

/**
 * The folder a `createSession` with `worktreePath` runs in.
 * Contract: topics/http-api-v0.md#run-in-a-git-worktree.
 */

/** A queued launch whose worktree was removed or replaced while it waited. */
export class WorktreeUnavailable extends CoreApiError {
  constructor(worktreePath: string) {
    super(
      "worktree_unavailable",
      `The session was not started, because its folder is no longer a linked worktree of the project: ${worktreePath}`,
      409,
    );
  }
}

/** The lost worktree behind a failed launch or copy, however it was wrapped. */
export function lostWorktree(error: unknown): WorktreeUnavailable | undefined {
  for (let cause = error; cause instanceof Error; cause = cause.cause)
    if (cause instanceof WorktreeUnavailable) return cause;
  return undefined;
}

/** Verifies a requested worktree and returns the physical folder to launch in. */
export async function resolveWorktreeTarget(
  projectPath: string,
  requested: string,
  mayFold?: WorktreeFoldPolicy,
): Promise<string> {
  if (isAbsolute(requested)) {
    const target = await physicalProjectPath(
      process.platform === "win32"
        ? canonicalizeProjectPath(resolve(requested))
        : requested,
    );
    if (await isWorktreeTarget(projectPath, target, mayFold)) return target;
  }
  // One answer for every refusal: a peer must not learn what a path holds.
  throw new CoreApiError(
    "invalid_request",
    "worktreePath must be the absolute path of an existing linked Git worktree of this project's repository, or of the same subfolder in it when the project is a subfolder. For the main checkout, or a worktree listed as its own project, send only that projectId",
    400,
  );
}

/** Repeats the check at launch, for a folder `resolveWorktreeTarget` returned. */
export async function assertWorktreeTarget(
  projectPath: string,
  worktreePath: string,
  mayFold?: WorktreeFoldPolicy,
): Promise<void> {
  if (!(await isWorktreeTarget(projectPath, worktreePath, mayFold)))
    throw new WorktreeUnavailable(worktreePath);
}

/**
 * The caller's launch check, as the dispatcher repeats it. A lost worktree is a
 * known refusal only until dispatch begins; a hosted worker may exist after it.
 */
export function authorizeCreation(
  authorize: () => Promise<void>,
): AuthorizeSessionCreation {
  return async ({ attempt }) => {
    try {
      await authorize();
    } catch (error) {
      if (
        error instanceof WorktreeUnavailable &&
        !["saved", "queued"].includes(attempt.state)
      )
        throw new Error(error.message, { cause: error });
      throw error;
    }
  };
}

async function isWorktreeTarget(
  projectPath: string,
  worktreePath: string,
  mayFold: WorktreeFoldPolicy | undefined,
): Promise<boolean> {
  return (
    // The Git check follows a link that replaced the folder since.
    (await physicalProjectPath(worktreePath)) === worktreePath &&
    (await isLinkedWorktreeOf(projectPath, worktreePath)) &&
    // Access rules can keep a worktree a project of its own, which the
    // caller's access to this project does not cover.
    (mayFold === undefined ||
      (await allows(mayFold, worktreePath, projectPath)))
  );
}

async function allows(
  mayFold: WorktreeFoldPolicy,
  worktreePath: string,
  projectPath: string,
): Promise<boolean> {
  try {
    return await mayFold(worktreePath, projectPath);
  } catch {
    // Throwing means undecided, which permits nothing.
    return false;
  }
}
