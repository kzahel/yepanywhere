import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { type StagedAttachmentRef, isUrlProjectId } from "@yep-anywhere/shared";
import type { Context } from "hono";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import type { WSEvents } from "hono/ws";
import type { MediaThumbnailService } from "../media/MediaThumbnailService.js";
import { serveFileThumbnail } from "../media/serveImageThumbnail.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { getDataDir } from "../config.js";
import { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import {
  type AttachmentStagingService,
  UploadManager,
  isSafeUploadPathSegment,
} from "../uploads/index.js";
import {
  resolveAttachmentFile,
  sessionAttachmentDirectories,
  sessionAttachmentFolders,
} from "../uploads/attachmentAccess.js";
import { createUntrustedFileResponseHeaders } from "./untrusted-file-response.js";
import { createUploadWebSocketEvents } from "./upload-websocket-events.js";
import { actingUsername } from "../auth/limitedLaunchPolicy.js";
import type { RendezDraftDelivery } from "../services/RendezDraftDelivery.js";
import type { SessionLaunchFolderSource } from "../supervisor/session-launch-folder.js";

// biome-ignore lint/suspicious/noExplicitAny: Complex third-party type from @hono/node-server
type UpgradeWebSocketFn = (createEvents: (c: Context) => WSEvents) => any;

export interface UploadDeps {
  scanner: ProjectScanner;
  upgradeWebSocket: UpgradeWebSocketFn;
  /** Maximum upload file size in bytes. 0 = unlimited */
  maxUploadSizeBytes?: number;
  attachmentStagingService?: AttachmentStagingService;
  storagePolicy?: ProjectStoragePolicy;
  rendezDraftDelivery?: RendezDraftDelivery;
  /** Finds files stored with a session that runs outside its project's folder. */
  sessionMetadataService?: SessionLaunchFolderSource;
  /** Answers `?w=`; without it every request gets the original. */
  thumbnails?: MediaThumbnailService;
}

interface DraftAttachmentRefsBody {
  refs?: StagedAttachmentRef[];
}

interface MaterializeDraftAttachmentsBody extends DraftAttachmentRefsBody {
  batchId?: string;
}

function stagingRouteErrorStatus(error: unknown): 400 | 404 | 409 | 500 {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("Invalid ")) return 400;
  if (message.includes("not found")) return 404;
  if (message.includes("missing or invalid")) return 409;
  if (message.includes("unexpected size")) return 409;
  return 500;
}

function stagingRouteErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Attachment staging failed";
}

function isStagedAttachmentRefArray(
  value: unknown,
): value is StagedAttachmentRef[] {
  return Array.isArray(value);
}

export function createUploadRoutes(deps: UploadDeps): Hono {
  const routes = new Hono();
  const stagingFor = (c: Context) =>
    deps.attachmentStagingService?.forUser(actingUsername(c) ?? null);
  const storagePolicy =
    deps.storagePolicy ??
    new ProjectStoragePolicy({
      dataDir: getDataDir(),
      getMode: () => "app-data",
    });
  const uploadManager = new UploadManager({
    maxUploadSizeBytes: deps.maxUploadSizeBytes,
    storagePolicy,
  });

  routes.get(
    "/projects/:projectId/sessions/:sessionId/upload/ws",
    deps.upgradeWebSocket((c) => {
      const projectId = c.req.param("projectId") as string;
      const sessionId = c.req.param("sessionId") as string;
      let projectPath: string | null = null;

      const validate = async (): Promise<boolean> => {
        if (!isUrlProjectId(projectId)) {
          return false;
        }

        // Validate project exists, including first-time directories that have
        // not produced provider session files yet.
        const project = await deps.scanner.getOrCreateProject(projectId);
        if (!project) {
          return false;
        }
        projectPath = project.path;

        return true;
      };

      return createUploadWebSocketEvents(
        validate,
        "Project validation failed",
        {
          startUpload: async (msg) => {
            const { uploadId } = await uploadManager.startUpload(
              projectId,
              sessionId,
              msg.name,
              msg.size,
              msg.mimeType,
              projectPath ?? undefined,
              msg.width !== undefined && msg.height !== undefined
                ? { width: msg.width, height: msg.height }
                : undefined,
            );
            return { uploadId };
          },
          writeChunk: (uploadId, chunk) =>
            uploadManager.writeChunk(uploadId, chunk),
          completeUpload: async (uploadId) => {
            const file = await uploadManager.completeUpload(uploadId);
            return { type: "complete", file };
          },
          cancelUpload: (uploadId) => uploadManager.cancelUpload(uploadId),
        },
      );
    }),
  );

  routes.get(
    "/attachments/staging/drafts/upload/ws",
    deps.upgradeWebSocket((c) => {
      const staging = stagingFor(c);
      return createUploadWebSocketEvents(
        async () => staging !== undefined,
        "Attachment staging is unavailable",
        {
          startUpload: async (msg) => {
            if (!staging) {
              throw new Error("Attachment staging is unavailable");
            }
            return staging.startDraftUpload({
              batchId: msg.batchId,
              originalName: msg.name,
              size: msg.size,
              mimeType: msg.mimeType,
              ...(msg.width !== undefined ? { width: msg.width } : {}),
              ...(msg.height !== undefined ? { height: msg.height } : {}),
            });
          },
          writeChunk: (uploadId, chunk) => {
            if (!staging) {
              throw new Error("Attachment staging is unavailable");
            }
            return staging.writeChunk(uploadId, chunk);
          },
          completeUpload: async (uploadId) => {
            if (!staging) {
              throw new Error("Attachment staging is unavailable");
            }
            const stagedRef = await staging.completeUpload(uploadId);
            return {
              type: "complete",
              stagedRef,
              batchId: stagedRef.batchId,
            };
          },
          cancelUpload: (uploadId) => {
            if (!staging) {
              return Promise.resolve();
            }
            return staging.cancelUpload(uploadId);
          },
        },
      );
    }),
  );

  routes.post("/attachments/staging/drafts/:batchId/validate", async (c) => {
    if (!deps.attachmentStagingService) {
      return c.json({ error: "Attachment staging is unavailable" }, 404);
    }

    let body: DraftAttachmentRefsBody;
    try {
      body = await c.req.json<DraftAttachmentRefsBody>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    if (!isStagedAttachmentRefArray(body.refs)) {
      return c.json({ error: "refs must be an array" }, 400);
    }

    try {
      const refs = await stagingFor(c)!.validateDraftRefs(
        c.req.param("batchId"),
        body.refs,
      );
      return c.json({ refs });
    } catch (error) {
      return c.json(
        { error: stagingRouteErrorMessage(error) },
        stagingRouteErrorStatus(error),
      );
    }
  });

  routes.delete(
    "/attachments/staging/drafts/:batchId/:attachmentId",
    async (c) => {
      if (!deps.attachmentStagingService) {
        return c.json({ error: "Attachment staging is unavailable" }, 404);
      }

      try {
        const deleted = await stagingFor(c)!.deleteDraftAttachment(
          c.req.param("batchId"),
          c.req.param("attachmentId"),
        );
        if (!deleted) {
          return c.json({ error: "Staged attachment not found" }, 404);
        }
        return c.json({ deleted });
      } catch (error) {
        return c.json(
          { error: stagingRouteErrorMessage(error) },
          stagingRouteErrorStatus(error),
        );
      }
    },
  );

  routes.post(
    "/projects/:projectId/sessions/:sessionId/attachments/staging/materialize",
    async (c) => {
      if (!deps.attachmentStagingService) {
        return c.json({ error: "Attachment staging is unavailable" }, 404);
      }

      const projectId = c.req.param("projectId") as string;
      const sessionId = c.req.param("sessionId") as string;
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID" }, 400);
      }

      let body: MaterializeDraftAttachmentsBody;
      try {
        body = await c.req.json<MaterializeDraftAttachmentsBody>();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      if (!body.batchId) {
        return c.json({ error: "batchId is required" }, 400);
      }
      if (!isStagedAttachmentRefArray(body.refs)) {
        return c.json({ error: "refs must be an array" }, 400);
      }

      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) {
        return c.json({ error: "Unknown project" }, 404);
      }

      try {
        if (!actingUsername(c)) deps.rendezDraftDelivery?.claim(body.refs);
        const files = await stagingFor(
          c,
        )!.materializeDraftAttachmentsForSession({
          batchId: body.batchId,
          refs: body.refs,
          projectPath: project.path,
          sessionId,
        });
        return c.json({ files });
      } catch (error) {
        return c.json(
          { error: stagingRouteErrorMessage(error) },
          stagingRouteErrorStatus(error),
        );
      }
    },
  );

  routes.get(
    "/projects/:projectId/sessions/:sessionId/upload/:filename",
    async (c) => {
      const projectId = c.req.param("projectId") as string;
      const sessionId = c.req.param("sessionId") as string;
      const filename = c.req.param("filename") as string;

      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID" }, 400);
      }

      // Validate filename - must have UUID prefix format
      if (
        !filename ||
        !/^[0-9a-f-]{36}_/.test(filename) ||
        !isSafeUploadPathSegment(filename)
      ) {
        return c.json({ error: "Invalid filename" }, 400);
      }

      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) {
        return c.json({ error: "Unknown project" }, 404);
      }

      try {
        let found: { path: string; size: number } | null = null;
        for (const location of sessionAttachmentFolders(
          deps.sessionMetadataService,
          sessionId,
          projectId,
          project.path,
        ).flatMap((folder) =>
          sessionAttachmentDirectories(
            storagePolicy,
            folder,
            projectId,
            sessionId,
          ),
        )) {
          const path = await resolveAttachmentFile(location, filename);
          if (!path) continue;
          const stats = await stat(path);
          if (stats.isFile()) {
            found = { path, size: stats.size };
            break;
          }
        }

        // The URL's session segment is the physical directory named by the
        // persisted file path (the client derives it there), so an exact
        // candidate lookup suffices. See topics/attachment-storage.md.
        if (!found) {
          return c.json({ error: "File not found" }, 404);
        }
        const foundPath = found.path;

        const ext = filename.split(".").pop()?.toLowerCase() ?? "";
        const mimeTypes: Record<string, string> = {
          png: "image/png",
          jpg: "image/jpeg",
          jpeg: "image/jpeg",
          gif: "image/gif",
          webp: "image/webp",
          svg: "image/svg+xml",
          pdf: "application/pdf",
          txt: "text/plain",
          json: "application/json",
        };
        const contentType = mimeTypes[ext] ?? "application/octet-stream";
        const thumbnail = await serveFileThumbnail(c, deps.thumbnails, {
          path: foundPath,
          mimeType: contentType,
        });
        if (thumbnail) return thumbnail;

        const headers = createUntrustedFileResponseHeaders({
          baseHeaders: {
            "Cache-Control": "private, max-age=3600",
            "Content-Length": found.size.toString(),
          },
          contentType,
          filePath: filename,
        });
        headers.forEach((value, name) => {
          c.header(name, value);
        });

        return stream(c, async (s) => {
          const readable = createReadStream(foundPath);
          for await (const chunk of readable) {
            await s.write(chunk);
          }
        });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return c.json({ error: "File not found" }, 404);
        }
        console.error("[Upload] Error serving file:", err);
        return c.json({ error: "Internal error" }, 500);
      }
    },
  );

  return routes;
}
