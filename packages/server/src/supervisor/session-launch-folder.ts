import {
  isYaSessionId,
  type NativeSessionFamily,
  nativeSessionFamily,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { decodeProjectId, encodeProjectId } from "../projects/paths.js";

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
};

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
  const identity = isYaSessionId(sessionId)
    ? saved?.identities?.resolveYa(sessionId)
    : undefined;
  // A session older than stored identities has its first project only if moved.
  const startedIn = identity?.native
    ? identity.projectId
    : metadata?.transcriptProjectId;
  const provider = identity?.provider ?? metadata?.provider;
  return startedIn &&
    provider &&
    FOLDER_BOUND_FAMILIES.has(nativeSessionFamily(provider))
    ? {
        folder: decodeProjectId(startedIn),
        projectId: metadata?.workingProjectId ?? startedIn,
      }
    : { folder: requestedFolder, projectId: encodeProjectId(requestedFolder) };
}
