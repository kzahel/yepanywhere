import type { SessionHandoffTarget, UrlProjectId } from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import {
  filedProjectId,
  listedProjectId,
} from "../metadata/session-working-project.js";
import { missingProjectFolder } from "../projects/launch-project.js";
import {
  decodeProjectId,
  encodeProjectId,
  isPathGone,
  isProjectFolder,
} from "../projects/paths.js";
import { sandboxWorkingProjectPath } from "../sessions/session-sandbox-inheritance.js";
import { worktreeFolderOwner } from "../supervisor/creation-worktree.js";
import { successorWorktreeOwner } from "../supervisor/session-launch-folder.js";
import type { Project } from "../supervisor/types.js";
import {
  findSessionWorkProjectId,
  type SessionFolderLookupDeps,
} from "./session-folder-lookup.js";

/**
 * The folder project an action on a session works in, opened, or why it cannot
 * be: a worktree that was deleted is named, and nothing runs in its main
 * project instead.
 *
 * Contract: topics/project-paths.md § Continuing a worktree's session.
 */

/** A refusal to answer a request with. */
export interface WorkProjectRefusal {
  status: 404 | 409 | 503;
  body: { error: string; reason?: "project-folder-missing" };
}

const NOT_FOUND: WorkProjectRefusal = {
  status: 404,
  body: { error: "Project not found or path does not exist" },
};

interface WorkProject {
  projectId: UrlProjectId;
  project: Project;
  /** The project whose worktree the successor's folder is, by link or saved. */
  worktreeOwner?: UrlProjectId;
}

/** A folder that is neither there nor known to be gone: nothing follows from it. */
const unreadableFolder = (path: string): WorkProjectRefusal => ({
  status: 503,
  body: {
    error: `This folder could not be checked, so nothing was started: ${path}. Try again once it can be read.`,
  },
});

interface DeletedWorktree {
  path: string;
  /** The project the session is listed under. */
  ownerId: UrlProjectId;
}

/**
 * Whether the folder a session works in is a worktree that was deleted. Only a
 * folder known to be gone counts: an unmounted or unreadable one is refused.
 */
async function findDeletedWorktree(
  saved: SessionMetadataService | undefined,
  sessionId: string,
  folderId: UrlProjectId,
): Promise<{ deleted?: DeletedWorktree } | { refusal: WorkProjectRefusal }> {
  const metadata = saved?.getMetadata?.(sessionId);
  const path = decodeProjectId(folderId);
  const ownerId = filedProjectId(saved, metadata, folderId);
  const isWorktree =
    metadata?.worktreePath === path ||
    listedProjectId(saved, folderId) !== folderId;
  if (!isWorktree || ownerId === folderId || (await isProjectFolder(path)))
    return {};
  return (await isPathGone(path))
    ? { deleted: { path, ownerId } }
    : { refusal: unreadableFolder(path) };
}

function folderOwner(
  {
    sessionMetadataService: saved,
  }: Pick<SessionFolderLookupDeps, "sessionMetadataService">,
  sessionId: string,
  projectId: UrlProjectId,
  folderId: UrlProjectId,
): UrlProjectId | undefined {
  const folder = decodeProjectId(folderId);
  return worktreeFolderOwner(
    saved,
    folder,
    successorWorktreeOwner(saved?.getMetadata?.(sessionId), projectId, folder),
  );
}

/** The folder a successor of this session starts in, as a project. */
function successorFolderId(
  saved: SessionMetadataService | undefined,
  sessionId: string,
  projectId: UrlProjectId,
): UrlProjectId {
  return encodeProjectId(
    sandboxWorkingProjectPath(
      saved?.getMetadata?.(sessionId),
      decodeProjectId(projectId),
    ),
  );
}

/**
 * As {@link openSessionWorkProject}, for a project already found. `folderId`
 * is the folder the action runs in, when that is not the project's own.
 */
export async function openWorkProject(
  deps: Pick<SessionFolderLookupDeps, "scanner" | "sessionMetadataService">,
  sessionId: string,
  projectId: UrlProjectId,
  folderId: UrlProjectId = projectId,
): Promise<WorkProject | { refusal: WorkProjectRefusal }> {
  const found = await findDeletedWorktree(
    deps.sessionMetadataService,
    sessionId,
    folderId,
  );
  if ("refusal" in found) return found;
  const missing =
    found.deleted && (await missingProjectFolder(found.deleted.path));
  if (missing) return { refusal: { status: 409, body: missing } };
  const project = await deps.scanner.getOrCreateProject(projectId);
  return project
    ? {
        projectId,
        project,
        worktreeOwner: folderOwner(deps, sessionId, projectId, folderId),
      }
    : { refusal: NOT_FOUND };
}

export async function openSessionWorkProject(
  deps: SessionFolderLookupDeps,
  sessionId: string,
  requestedProjectId: UrlProjectId,
): Promise<WorkProject | { refusal: WorkProjectRefusal }> {
  const projectId = await findSessionWorkProjectId(
    deps,
    sessionId,
    requestedProjectId,
  );
  return openWorkProject(
    deps,
    sessionId,
    projectId,
    successorFolderId(deps.sessionMetadataService, sessionId, projectId),
  );
}

/** The source of a handoff, and where its successor starts. */
interface HandoffPlace extends WorkProject {
  folder: string;
  /** The project whose worktree `folder` is, when the source keeps it. */
  worktreeOf?: UrlProjectId;
  target: SessionHandoffTarget;
}

/** Where the handoff of a session whose worktree was deleted starts. */
async function openDeletedWorktreeHandoff(
  deps: SessionFolderLookupDeps,
  projectId: UrlProjectId,
  worktree: DeletedWorktree,
): Promise<HandoffPlace | { refusal: WorkProjectRefusal }> {
  const [project, owner] = await Promise.all([
    // All that may be left of it is what its sessions saved.
    deps.scanner.getOrCreateProject(projectId, undefined, {
      savedSession: true,
    }),
    deps.scanner.getOrCreateProject(worktree.ownerId),
  ]);
  if (!project) return { refusal: NOT_FOUND };
  const ownerPath = decodeProjectId(worktree.ownerId);
  if (!owner || !(await isProjectFolder(owner.path)))
    return {
      refusal: (await isPathGone(ownerPath))
        ? {
            status: 404,
            body: {
              error: `This session's worktree no longer exists, and neither does its project's folder: ${ownerPath}`,
            },
          }
        : unreadableFolder(ownerPath),
    };
  return {
    projectId,
    project,
    folder: owner.path,
    target: {
      projectId: owner.id,
      path: owner.path,
      deletedWorktreePath: worktree.path,
    },
  };
}

/**
 * The project to read a handoff's source from and the folder its successor
 * starts in. A handoff takes only what the transcript says, so when the
 * source's worktree was deleted it starts in the project the source is listed
 * under, if that is still there.
 */
export async function openHandoffPlace(
  deps: SessionFolderLookupDeps,
  sessionId: string,
  requestedProjectId: UrlProjectId,
): Promise<HandoffPlace | { refusal: WorkProjectRefusal }> {
  const projectId = await findSessionWorkProjectId(
    deps,
    sessionId,
    requestedProjectId,
  );
  const found = await findDeletedWorktree(
    deps.sessionMetadataService,
    sessionId,
    successorFolderId(deps.sessionMetadataService, sessionId, projectId),
  );
  if ("refusal" in found) return found;
  if (found.deleted)
    return openDeletedWorktreeHandoff(deps, projectId, found.deleted);
  const project = await deps.scanner.getOrCreateProject(projectId);
  if (!project) return { refusal: NOT_FOUND };
  const metadata = deps.sessionMetadataService?.getMetadata?.(sessionId);
  const folder = sandboxWorkingProjectPath(metadata, project.path);
  const worktreeOf = successorWorktreeOwner(metadata, projectId, folder);
  return {
    projectId,
    project,
    folder,
    worktreeOf,
    worktreeOwner: folderOwner(
      deps,
      sessionId,
      projectId,
      encodeProjectId(folder),
    ),
    target: {
      projectId: listedProjectId(
        deps.sessionMetadataService,
        worktreeOf ?? encodeProjectId(folder),
      ),
      path: folder,
    },
  };
}
