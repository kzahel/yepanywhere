import { isYaSessionId, type NativeSessionFamily } from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { decodeProjectId } from "../projects/paths.js";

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
 * The folder a stopped session's next process runs in. Usually the requested
 * one, its working project's; a sandbox or a folder-bound conversation keeps
 * its own, however the session has since been filed.
 */
export function sessionLaunchFolder(
  saved: SessionLaunchFolderSource | undefined,
  sessionId: string,
  requestedFolder: string,
): string {
  const metadata = saved?.getMetadata(sessionId);
  if (metadata?.sandboxLevel === "project-write")
    return metadata.sandboxProjectPath ?? requestedFolder;
  const identity = isYaSessionId(sessionId)
    ? saved?.identities?.resolveYa(sessionId)
    : undefined;
  return identity?.native && FOLDER_BOUND_FAMILIES.has(identity.native.family)
    ? decodeProjectId(identity.projectId)
    : requestedFolder;
}
