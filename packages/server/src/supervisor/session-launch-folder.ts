import {
  isYaSessionId,
  type NativeSessionFamily,
  nativeSessionFamily,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import {
  filedProjectId,
  listedProjectId,
  type WorktreeFiling,
} from "../metadata/session-working-project.js";
import { decodeProjectId, encodeProjectId } from "../projects/paths.js";
import type { SessionCreationStore } from "../sessions/SessionCreationStore.js";

/**
 * Families whose native conversation belongs to the folder it started in:
 * their adapters refuse to continue it from any other
 * (topics/session-identity.md § Folder a resumed session runs in).
 */
const FOLDER_BOUND_FAMILIES: ReadonlySet<NativeSessionFamily> = new Set([
  "antigravity",
  "grok",
  "pi",
]);

/** The parts of saved session state that settle where a session runs. */
export type SessionLaunchFolderSource = Pick<
  SessionMetadataService,
  "getMetadata"
> & {
  identities?: Pick<SessionMetadataService["identities"], "resolveYa">;
  creations?: Pick<SessionCreationStore, "getForSession">;
} & WorktreeFiling;

/** The folder project a stopped session's conversation started in. */
function startedInProject(
  saved: SessionLaunchFolderSource | undefined,
  sessionId: string,
): UrlProjectId | undefined {
  const identity = isYaSessionId(sessionId)
    ? saved?.identities?.resolveYa(sessionId)
    : undefined;
  // A session older than stored identities has its first project only if moved.
  return identity?.native
    ? identity.projectId
    : saved?.getMetadata(sessionId)?.transcriptProjectId;
}

/** Whether a session's own folder is known without reading its transcript. */
export function hasSavedSessionFolder(
  saved: SessionLaunchFolderSource | undefined,
  sessionId: string,
): boolean {
  return startedInProject(saved, sessionId) !== undefined;
}

/**
 * The project a stopped session is listed under now, by the folder it started
 * in and the current worktree links. `known` is the last answer, for a
 * session that saved no folder.
 */
export function currentListedProjectId(
  saved: SessionLaunchFolderSource | undefined,
  sessionId: string,
  known: UrlProjectId,
): UrlProjectId {
  return filedProjectId(
    saved,
    saved?.getMetadata(sessionId),
    startedInProject(saved, sessionId) ?? known,
  );
}

/**
 * Whether a session YA started in a worktree is still listed under that
 * worktree's owner, not moved to another project since. Without a recorded
 * link the session's own creation says whose worktree it was.
 */
function isUnderWorktreeOwner(
  saved: SessionLaunchFolderSource,
  sessionId: string,
  worktree: { path: string; id: UrlProjectId; filed: UrlProjectId },
): boolean {
  if (listedProjectId(saved, worktree.id) === worktree.filed) return true;
  const created = isYaSessionId(sessionId)
    ? saved.creations?.getForSession(sessionId)?.request
    : undefined;
  return (
    created?.worktreePath === worktree.path &&
    listedProjectId(saved, created.projectId) === worktree.filed
  );
}

/**
 * The project whose folder an action on this session works in. A request names
 * the project the session is listed under; one that runs in a worktree of
 * that project still works in the worktree, unless it was filed elsewhere.
 * It makes no difference whether YA or a terminal started it there.
 */
export function sessionWorkProjectId(
  saved: SessionLaunchFolderSource | undefined,
  sessionId: string,
  requestedProjectId: UrlProjectId,
): UrlProjectId {
  const metadata = saved?.getMetadata(sessionId);
  if (saved && metadata?.worktreePath) {
    const path = metadata.worktreePath;
    const id = encodeProjectId(path);
    const filed = filedProjectId(saved, metadata, id);
    return listedProjectId(saved, requestedProjectId) === filed &&
      isUnderWorktreeOwner(saved, sessionId, { path, id, filed })
      ? id
      : requestedProjectId;
  }
  // Without links there is nothing to translate, whatever the session is.
  if (!saved?.worktreeLinks) return requestedProjectId;
  const startedIn = startedInProject(saved, sessionId);
  if (!startedIn || listedProjectId(saved, startedIn) === startedIn)
    return requestedProjectId;
  const pinned = metadata?.workingProjectId;
  return (pinned === undefined || pinned === startedIn) &&
    listedProjectId(saved, startedIn) ===
      listedProjectId(saved, requestedProjectId)
    ? startedIn
    : requestedProjectId;
}

/**
 * The project to save for a successor in `folder` of a session YA started in
 * that worktree, along with the worktree itself. The successor is then listed
 * and resumed as its source is. Undefined for any other session: its successor
 * is filed by the folder it runs in.
 */
export function successorWorktreeOwner(
  source:
    | { worktreePath?: string; workingProjectId?: UrlProjectId }
    | undefined,
  workProjectId: UrlProjectId,
  folder: string,
): UrlProjectId | undefined {
  return source?.workingProjectId &&
    source.worktreePath === folder &&
    encodeProjectId(folder) === workProjectId
    ? source.workingProjectId
    : undefined;
}

/**
 * Where a stopped session's next process runs, and the project it counts
 * under. Usually both are the requested, working project's; a sandbox, a
 * worktree session or a folder-bound conversation keeps its own folder, however
 * the session has since been filed.
 */
export function sessionLaunchPlace(
  saved: SessionLaunchFolderSource | undefined,
  sessionId: string,
  requestedFolder: string,
): { folder: string; projectId: UrlProjectId } {
  const metadata = saved?.getMetadata(sessionId);
  if (metadata?.sandboxLevel === "project-write") {
    const folder = metadata.sandboxProjectPath ?? requestedFolder;
    return {
      folder,
      projectId: metadata.workingProjectId ?? encodeProjectId(folder),
    };
  }
  if (metadata?.worktreePath)
    return {
      folder: metadata.worktreePath,
      projectId:
        metadata.workingProjectId ?? encodeProjectId(metadata.worktreePath),
    };
  const requestedId = encodeProjectId(requestedFolder);
  const workId = sessionWorkProjectId(saved, sessionId, requestedId);
  // Filed under its owner, so the owner is what a request names.
  if (workId !== requestedId)
    return { folder: decodeProjectId(workId), projectId: workId };
  const startedIn = startedInProject(saved, sessionId);
  const provider =
    (isYaSessionId(sessionId)
      ? saved?.identities?.resolveYa(sessionId)?.provider
      : undefined) ?? metadata?.provider;
  return startedIn &&
    provider &&
    FOLDER_BOUND_FAMILIES.has(nativeSessionFamily(provider))
    ? {
        folder: decodeProjectId(startedIn),
        projectId: metadata?.workingProjectId ?? startedIn,
      }
    : { folder: requestedFolder, projectId: requestedId };
}
