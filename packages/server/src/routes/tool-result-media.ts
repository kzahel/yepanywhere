import { isUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { principalFor } from "../auth/limitedLaunchPolicy.js";
import type { MediaThumbnailService } from "../media/MediaThumbnailService.js";
import {
  handleThumbnailValidator,
  serveHandleThumbnail,
} from "../media/serveImageThumbnail.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { findSessionToolResultMedia } from "../media/session-tool-result-media.js";
import type { SessionLaunchFolderSource } from "../supervisor/session-launch-folder.js";
import {
  createByteRangeResponse,
  createMutableFileCacheMetadata,
  createMutableFileResponse,
  type MutableFileSnapshot,
  openMutableFileSnapshot,
} from "./mutable-file-cache.js";

interface ToolResultMediaRoutesDeps {
  scanner: ProjectScanner;
  store: ToolResultMediaStore;
  thumbnails?: MediaThumbnailService;
  metadata?: SessionLaunchFolderSource;
}

export function createToolResultMediaRoutes(
  deps: ToolResultMediaRoutesDeps,
): Hono {
  const routes = new Hono();

  routes.get(
    "/projects/:projectId/sessions/:sessionId/media/:mediaId",
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }

      const project =
        (await deps.scanner.getProject(projectId)) ??
        (await deps.scanner.getOrCreateProject?.(projectId));
      if (!project) {
        return c.json({ error: "Media not found" }, 404);
      }

      const { sessionId, mediaId } = c.req.param();
      const media = await findSessionToolResultMedia(
        deps.store,
        deps.metadata,
        { projectPath: project.path, projectId, sessionId, mediaId },
        principalFor(c),
      );
      if (!media) {
        return c.json({ error: "Media not found" }, 404);
      }
      const thumbnail = await serveHandleThumbnail(
        c,
        deps.thumbnails,
        handleThumbnailValidator(projectId, sessionId, mediaId),
        media,
      );
      if (thumbnail) return thumbnail;

      const headers = new Headers({
        "Content-Type": media.mimeType,
        "Content-Length": media.byteLength.toString(),
        "Cache-Control": media.persistent
          ? "private, max-age=31536000, immutable"
          : "private, no-store",
        "X-Content-Type-Options": "nosniff",
      });
      const { bytes } = media;
      if (bytes) {
        return createByteRangeResponse(
          c.req.raw.headers,
          bytes.byteLength,
          headers,
          (start, end) =>
            bytes.subarray(start, end + 1) as Uint8Array<ArrayBuffer>,
        );
      }
      const snapshot = media.path
        ? await openStoredMedia(media.path)
        : undefined;
      if (!snapshot) return c.json({ error: "Media not found" }, 404);
      headers.set("Content-Length", snapshot.stats.size.toString());
      // Hono answers HEAD by dropping a GET's body, which would leave the
      // opened file to garbage collection.
      if (c.req.method === "HEAD") {
        await snapshot.handle.close();
        headers.set("Accept-Ranges", "bytes");
        return new Response(null, { headers });
      }
      return createMutableFileResponse(
        c.req.raw.headers,
        snapshot,
        createMutableFileCacheMetadata(snapshot.stats),
        headers,
      );
    },
  );

  return routes;
}

/** The stored file, or null when retention removed it after the lookup. */
async function openStoredMedia(
  path: string,
): Promise<MutableFileSnapshot | null> {
  try {
    return await openMutableFileSnapshot(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}
