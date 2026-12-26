import type { UrlProjectId } from "@yep-anywhere/shared";
import type { ProjectFileLinkOptions } from "../augments/project-file-link-options.js";
import { levelFor } from "../auth/limitedUserPolicy.js";
import type { Principal } from "../auth/principal.js";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../metadata/index.js";
import {
  sessionWorktreePath,
  type WorktreeFiling,
} from "../metadata/session-working-project.js";
import { encodeProjectId } from "../projects/paths.js";
import {
  type ProjectPathIndex,
  tryClaimProjectPathIndex,
} from "../projects/projectPathIndex.js";
import type { Process } from "../supervisor/Process.js";

/**
 * The folder a session's relative file names are written against, by the
 * project id its links open them with.
 *
 * Contract: topics/project-paths.md § Files opened from a worktree's session.
 */
export interface SessionFileFolder {
  projectId: UrlProjectId;
  projectPath: string;
  /**
   * The reader's access to the session does not cover this folder, so nothing
   * may be looked up in it on their behalf.
   */
  unreadable?: true;
}

/**
 * A worktree session names files in its worktree, whatever project it is
 * listed under. The main checkout may hold different bytes at the same path,
 * so it never stands in, not even once the worktree is deleted: then nothing
 * is found and a link opens to "not found".
 */
export function sessionFileFolder(
  filing: WorktreeFiling | undefined,
  saved: SessionMetadata | undefined,
  session: {
    transcriptProjectId: UrlProjectId;
    workingProjectId: UrlProjectId;
    workingProject: { path: string };
  },
  reader: Principal,
): SessionFileFolder {
  const worktree = sessionWorktreePath(
    filing,
    saved,
    session.transcriptProjectId,
  );
  return worktree === undefined
    ? {
        projectId: session.workingProjectId,
        projectPath: session.workingProject.path,
      }
    : worktreeFileFolder(
        worktree,
        (folderId) =>
          reader.kind !== "limited" ||
          levelFor(reader.grants, folderId) !== "none",
      );
}

/** The same for a running process, for a reader of every folder. */
export function processFileFolder(
  process: Pick<Process, "projectId" | "projectPath" | "sessionId">,
  saved: SavedSessions | undefined,
): SessionFileFolder {
  const worktree =
    saved &&
    sessionWorktreePath(
      saved,
      saved.getMetadata(process.sessionId),
      encodeProjectId(process.projectPath),
    );
  return worktree === undefined
    ? { projectId: process.projectId, projectPath: process.projectPath }
    : worktreeFileFolder(worktree, () => true);
}

/** The same for a connection that may read some folders. */
export async function processFileFolderFor(
  process: Pick<Process, "projectId" | "projectPath" | "sessionId">,
  saved: SavedSessions | undefined,
  mayRead: (folderId: UrlProjectId) => Promise<boolean>,
): Promise<SessionFileFolder> {
  const folder = processFileFolder(process, saved);
  return folder.projectId === process.projectId ||
    (await mayRead(folder.projectId))
    ? folder
    : { ...folder, unreadable: true };
}

function worktreeFileFolder(
  worktree: string,
  mayRead: (folderId: UrlProjectId) => boolean,
): SessionFileFolder {
  const projectId = encodeProjectId(worktree);
  return {
    projectId,
    projectPath: worktree,
    ...(mayRead(projectId) ? {} : { unreadable: true }),
  };
}

/** The saved sessions, with the worktree links they are filed by. */
export type SavedSessions = Pick<SessionMetadataService, "getMetadata"> &
  WorktreeFiling;

/** The path index link discovery may use in this folder, claimed. */
export async function claimFileFolderIndex(
  folder: SessionFileFolder,
): Promise<ProjectPathIndex | null> {
  return folder.unreadable
    ? null
    : tryClaimProjectPathIndex(folder.projectPath);
}

const NO_EXISTING_FILES = () => false;

/** What rendering needs to link the names of files in this folder. */
export function fileFolderLinks(
  { projectId, projectPath, unreadable }: SessionFileFolder,
  index: ProjectPathIndex | null,
  resolveAbsoluteFilePaths: ProjectFileLinkOptions["resolveAbsoluteFilePaths"],
): ProjectFileLinkOptions {
  return {
    projectId,
    projectPath,
    ...(index ? { index } : {}),
    // Without an index, rendering would otherwise look for itself. The same
    // function each time, because rendered text is cached by it.
    ...(unreadable ? { fileExists: NO_EXISTING_FILES } : {}),
    resolveAbsoluteFilePaths,
  };
}
