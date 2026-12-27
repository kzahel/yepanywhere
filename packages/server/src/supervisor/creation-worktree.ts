import { isYaSessionId, type UrlProjectId } from "@yep-anywhere/shared";
import {
  assertWorktreeTarget,
  authorizeCreation,
  WorktreeUnavailable,
} from "../core-api/worktree-target.js";
import { isLinkedWorktreeOf } from "../git/worktrees.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import {
  listedProjectId,
  type WorktreeFiling,
} from "../metadata/session-working-project.js";
import { decodeProjectId, encodeProjectId } from "../projects/paths.js";
import type { AuthorizeSessionCreation } from "../sessions/session-creation-authority.js";
import type { SavedCreationRequest } from "../sessions/session-creation-request.js";
import type { SavedSessionCreation } from "../sessions/SessionCreationStore.js";
import type { WorkerLaunchOptions } from "./WorkerQueue.js";

/**
 * A saved creation can wait behind a queue, a summary or a provider check while
 * its worktree is deleted, or another folder takes the path. Whoever dispatches
 * it repeats the check it was admitted with, against the owner saved then: links
 * follow what is on disk, so a replaced worktree may have lost its own by now.
 *
 * Contract: topics/project-paths.md § Continuing a worktree's session.
 */

/**
 * The project a session's saved folder is a worktree of. A link says so
 * whatever project the session was filed under since; without one, the project
 * it was created in does. `created` is undefined when nothing saved that.
 */
export function worktreeFolderOwner<T extends UrlProjectId | undefined>(
  filing: WorktreeFiling | undefined,
  folder: string,
  created: T,
): UrlProjectId | T {
  const folderId = encodeProjectId(folder);
  const linked = listedProjectId(filing, folderId);
  return linked === folderId ? created : linked;
}

/** The project a creation in `folder` recorded that folder as a worktree of. */
export function savedWorktreeOwner(
  request: SavedCreationRequest | null | undefined,
  folder: string,
): UrlProjectId | undefined {
  if (request?.projectPath !== folder) return undefined;
  return (
    request.worktreeOwner ??
    (request.worktreePath ? request.projectId : undefined)
  );
}

/**
 * A session's successor, or a creation that saved its folder's owner. Other
 * launches with a worktree come with a check of their own.
 */
function recheckedInWorktree({ request }: SavedSessionCreation): boolean {
  return (
    request?.intent === "copy" ||
    Boolean(request?.lineage?.continuedFrom || request?.worktreeOwner)
  );
}

/** Throws unless the worktree a creation was saved for is still its project's. */
async function assertCreationWorktree(
  filing: WorktreeFiling | undefined,
  saved: SavedSessionCreation | undefined,
): Promise<void> {
  if (!saved?.request || !recheckedInWorktree(saved)) return;
  const { request } = saved;
  const folder = request.projectPath;
  // A creation saved without its owner has only the link to say it.
  const ownerId =
    request.worktreeOwner ??
    worktreeFolderOwner(filing, folder, savedWorktreeOwner(request, folder));
  if (ownerId && request.worktreePath)
    await assertWorktreeTarget(decodeProjectId(ownerId), folder);
  else await assertWorktreeOf(ownerId, folder);
}

/** Throws when `folder` is no longer a linked worktree of its owner, if any. */
export async function assertWorktreeOf(
  ownerId: UrlProjectId | undefined,
  folder: string,
): Promise<void> {
  if (ownerId && !(await isLinkedWorktreeOf(decodeProjectId(ownerId), folder)))
    throw new WorktreeUnavailable(folder);
}

/** The caller's authority, followed by the worktree check. */
export function authorizeInWorktree(
  filing: WorktreeFiling | undefined,
  authorize: AuthorizeSessionCreation,
): AuthorizeSessionCreation {
  return async (saved) => {
    await authorize(saved);
    if (recheckedInWorktree(saved))
      await authorizeCreation(() => assertCreationWorktree(filing, saved))(
        saved,
      );
  };
}

/** Repeats the check when a new copy starts, however long its launch waited. */
export function copiedSessionLaunch(
  saved: SessionMetadataService | undefined,
  sessionId: string,
): Pick<WorkerLaunchOptions, "authorizeResume"> {
  return {
    authorizeResume: () =>
      assertCreationWorktree(
        saved,
        isYaSessionId(sessionId)
          ? saved?.creations?.getForSession(sessionId)
          : undefined,
      ),
  };
}
