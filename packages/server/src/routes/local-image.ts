import * as path from "node:path";
import { type Context, Hono } from "hono";
import type { MediaThumbnailService } from "../media/MediaThumbnailService.js";
import { serveFileThumbnail } from "../media/serveImageThumbnail.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { expandHomePath } from "../utils/expandHomePath.js";
import {
  createLocalResourcePathPolicy,
  LOCAL_MEDIA_CONTENT_TYPES,
} from "./local-resource-policy.js";
import {
  createMutableFileCacheMetadata,
  createMutableFileResponse,
  MUTABLE_FILE_CACHE_CONTROL,
  mutableFileCacheHeaders,
  type MutableFileOpener,
  openMutableFileSnapshot,
} from "./mutable-file-cache.js";
import type { SessionPathScopeResolver } from "./session-path-scope.js";
import { createUntrustedFileResponseHeaders } from "./untrusted-file-response.js";
import { readRendezOriginal } from "./rendez-original.js";

export interface LocalImageDeps {
  allowedPaths: string[] | (() => string[]);
  scanner?: Pick<ProjectScanner, "listProjects">;
  includeProjects?: () => boolean;
  openFile?: MutableFileOpener;
  /** Resolve paths as one session names them (the session-scoped mount). */
  scope?: SessionPathScopeResolver;
  /** Answers `?w=`; without it every request gets the original. */
  thumbnails?: MediaThumbnailService;
}

/**
 * Create routes for serving local images from allowed paths.
 *
 * Security: Only serves files that:
 * 1. Resolve (after symlink resolution) to a path under an allowed prefix
 * 2. Have a recognized image, video, or audio extension
 * 3. Are regular files (not directories, devices, etc.)
 */
export function createLocalImageRoutes(deps: LocalImageDeps) {
  const routes = new Hono();
  routes.get("/", createLocalImageHandler(deps));
  return routes;
}

/** The local-image GET handler, also mounted session-scoped with `scope`. */
export function createLocalImageHandler(deps: LocalImageDeps) {
  const pathPolicy = createLocalResourcePathPolicy(deps);

  return async (c: Context) => {
    const requestedPath = c.req.query("path");
    if (!requestedPath) {
      return c.json({ error: "Missing path parameter" }, 400);
    }

    const expandedPath = expandHomePath(requestedPath);
    if (!pathPolicy.isAbsolutePath(expandedPath)) {
      return c.json({ error: "Path must be absolute" }, 400);
    }
    const scoped = deps.scope?.(c, requestedPath);
    if (scoped && "status" in scoped) {
      return c.json({ error: scoped.error }, scoped.status);
    }
    const filePath = scoped?.hostPath ?? expandedPath;
    const requestPolicy = scoped
      ? createLocalResourcePathPolicy({ ...deps, ...scoped })
      : pathPolicy;

    const ext = path.extname(filePath).toLowerCase();
    const contentType = LOCAL_MEDIA_CONTENT_TYPES[ext];
    if (!contentType) {
      return c.json({ error: "Not a recognized media type" }, 400);
    }

    try {
      const resolved = await requestPolicy.resolveAllowedFilePath(filePath);
      if (!resolved.ok) {
        return c.json({ error: resolved.error }, resolved.status);
      }
      const { resolvedPath } = resolved.file;
      if (c.req.query("rendezOriginal") === "1") {
        const original = await readRendezOriginal(resolvedPath, requestPolicy);
        if (original) {
          return new Response(new Uint8Array(original.bytes), {
            headers: createUntrustedFileResponseHeaders({
              baseHeaders: { "Cache-Control": "private, no-store" },
              contentType: original.contentType,
              filePath: original.path,
            }),
          });
        }
      } else {
        const thumbnail = await serveFileThumbnail(c, deps.thumbnails, {
          path: resolvedPath,
          mimeType: contentType,
          cacheControl: MUTABLE_FILE_CACHE_CONTROL,
        });
        if (thumbnail) return thumbnail;
      }
      const snapshot = await openMutableFileSnapshot(
        resolvedPath,
        deps.openFile,
      );
      if (!snapshot) {
        return c.json({ error: "Path is not a file" }, 400);
      }
      const { stats } = snapshot;
      const cacheMetadata = createMutableFileCacheMetadata(stats);

      const headers = createUntrustedFileResponseHeaders({
        baseHeaders: {
          ...mutableFileCacheHeaders(cacheMetadata),
          "Content-Length": stats.size.toString(),
        },
        contentType,
        filePath: resolvedPath,
      });
      return await createMutableFileResponse(
        c.req.raw.headers,
        snapshot,
        cacheMetadata,
        headers,
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        return c.json({ error: "File not found" }, 404);
      }
      console.error("[LocalImage] Error serving file:", err);
      return c.json({ error: "Internal error" }, 500);
    }
  };
}
