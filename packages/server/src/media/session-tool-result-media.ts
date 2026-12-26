import type { UrlProjectId } from "@yep-anywhere/shared";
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
 * either project's id.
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
      if (media) return media;
    }
  }
  return null;
}
