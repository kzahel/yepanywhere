import type { UrlProjectId } from "@yep-anywhere/shared";
import { levelFor } from "../auth/limitedUserPolicy.js";
import type { Principal } from "../auth/principal.js";
import { sessionWorktreePath } from "../metadata/session-working-project.js";
import { encodeProjectId } from "../projects/paths.js";
import type { SessionLaunchFolderSource } from "../supervisor/session-launch-folder.js";
import { sessionAttachmentFolders } from "../uploads/attachmentAccess.js";
import type {
  ToolResultMediaFile,
  ToolResultMediaStore,
} from "./ToolResultMediaStore.js";

/**
 * Finds a stored tool result named by the project its session is listed under.
 * A session that runs in a worktree files its media with that folder, under
 * either project's id. Access to the session covers the bytes its transcript
 * holds; those read from a worktree's files take access to the worktree.
 */
export async function findSessionToolResultMedia(
  store: Pick<ToolResultMediaStore, "getMediaFile">,
  saved: SessionLaunchFolderSource | undefined,
  request: {
    projectPath: string;
    projectId: UrlProjectId;
    sessionId: string;
    mediaId: string;
  },
  reader: Principal,
): Promise<ToolResultMediaFile | null> {
  const { projectPath, projectId, sessionId, mediaId } = request;
  for (const folder of sessionAttachmentFolders(
    saved,
    sessionId,
    projectId,
    projectPath,
  )) {
    for (const id of new Set([projectId, encodeProjectId(folder)])) {
      const media = await store.getMediaFile(folder, id, sessionId, mediaId);
      if (media)
        return mayReadFileMedia(media, saved, sessionId, reader) ? media : null;
    }
  }
  return null;
}

function mayReadFileMedia(
  { fileFolder }: ToolResultMediaFile,
  saved: SessionLaunchFolderSource | undefined,
  sessionId: string,
  reader: Principal,
): boolean {
  return (
    fileFolder === undefined ||
    reader.kind !== "limited" ||
    sessionWorktreePath(saved, saved?.getMetadata(sessionId), fileFolder) ===
      undefined ||
    levelFor(reader.grants, fileFolder) !== "none"
  );
}
