/**
 * Static file serving for production mode.
 *
 * In production, we serve the built Vite output directly from the backend.
 * This provides a single-port deployment without needing a separate web server.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Hono } from "hono";
import { parseAccept } from "hono/utils/accept";
import {
  createMutableFileCacheMetadata,
  createMutableFileResponse,
  mutableFileCacheHeaders,
  openMutableFileSnapshot,
} from "../routes/mutable-file-cache.js";

export interface StaticServeOptions {
  /** Path to the built client dist directory */
  distPath: string;
  /** Optional base path prefix to strip from requests (e.g., "/_stable") */
  basePath?: string;
}

const APP_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "base-uri 'self'",
  "object-src 'none'",
  "script-src 'self' blob: 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  // blob: carries the file viewer's font specimens.
  "font-src 'self' data: blob:",
  "img-src 'self' data: blob: https:",
  "media-src 'self' data: blob: https:",
  // Artifact origins can be configured while this app document is open.
  // The viewer validates the selected origin and always applies its sandbox.
  "frame-src 'self' blob: http: https:",
  "connect-src 'self' http: https: ws: wss:",
  "worker-src 'self' blob:",
  "frame-ancestors 'self' tauri://localhost https://tauri.localhost",
].join("; ");

/**
 * Create Hono routes for serving static files.
 *
 * This serves:
 * - Static assets (JS, CSS, images) with appropriate headers
 * - index.html for all other routes (SPA fallback)
 */
export function createStaticRoutes(options: StaticServeOptions): Hono {
  const { basePath } = options;
  const distPath = path.resolve(options.distPath);
  const app = new Hono();

  // Check if dist directory exists
  if (!fs.existsSync(distPath)) {
    console.warn(
      `[Static] Warning: dist directory not found at ${distPath}. Run 'pnpm build' first.`,
    );
  }

  // Path to index.html for SPA fallback (read fresh each request to pick up rebuilds)
  const indexPath = path.join(distPath, "index.html");

  // Serve static files
  app.get("*", async (c) => {
    let reqPath = c.req.path;

    // Strip base path prefix if configured (e.g., "/_stable" -> "")
    if (basePath && reqPath.startsWith(basePath)) {
      reqPath = reqPath.slice(basePath.length) || "/";
    }

    // Try to serve the exact file
    const requestFilePath = reqPath.startsWith("/")
      ? reqPath.slice(1)
      : reqPath;
    const filePath = path.resolve(distPath, requestFilePath);

    // Security: ensure we're not escaping the dist directory
    if (!isPathInsideDirectory(filePath, distPath)) {
      return c.text("Forbidden", 403);
    }

    try {
      const immutable = isImmutableClientAssetPath(reqPath);
      const ext = path.extname(filePath).toLowerCase();
      const negotiated = immutable && ENCODED_ASSET_EXTENSIONS.has(ext);
      const selected = await openRepresentation(
        filePath,
        negotiated ? c.req.header("Accept-Encoding") : undefined,
      );

      if (selected) {
        const { snapshot, encoding } = selected;
        const metadata = createMutableFileCacheMetadata(snapshot.stats);
        const headers = new Headers({
          ...mutableFileCacheHeaders(metadata),
          "Content-Type": getContentType(ext),
          "Content-Length": String(snapshot.stats.size),
          // Content-addressed assets never change; everything else revalidates.
          "Cache-Control": immutable
            ? "public, max-age=31536000, immutable"
            : "public, max-age=0, must-revalidate",
        });
        if (negotiated) headers.set("Vary", "Accept-Encoding");
        if (encoding) headers.set("Content-Encoding", encoding);

        // Browser-enforced policy for app documents. The inline allowance is
        // limited to the packaged theme bootstrap and generated component CSS.
        if (ext === ".html") {
          headers.set("Content-Security-Policy", APP_CONTENT_SECURITY_POLICY);
        }

        // Hono answers HEAD by dropping a GET's body, which would leave the
        // opened file to garbage collection.
        if (c.req.method === "HEAD") {
          await snapshot.handle.close();
          headers.set("Accept-Ranges", "bytes");
          return new Response(null, { headers });
        }
        return await createMutableFileResponse(
          c.req.raw.headers,
          snapshot,
          metadata,
          headers,
        );
      }
      // Not a file (e.g., directory), fall through to SPA fallback
    } catch (err) {
      // Only fall through to SPA for missing files, not for other errors
      const isNotFound =
        err instanceof Error &&
        "code" in err &&
        (err as NodeJS.ErrnoException).code === "ENOENT";
      if (!isNotFound) {
        console.error(`[Static] Error serving ${filePath}:`, err);
      }
    }

    // SPA fallback: serve index.html for all other routes
    // Read fresh each time to pick up rebuilds without server restart
    try {
      const indexHtml = await fs.promises.readFile(indexPath, "utf-8");
      return c.html(indexHtml, 200, {
        "Content-Security-Policy": APP_CONTENT_SECURITY_POLICY,
        // Don't cache index.html (hashed asset paths change on rebuild)
        "Cache-Control": "no-cache",
      });
    } catch {
      return c.text(
        "Not found. Did you run 'pnpm build' to build the client?",
        404,
      );
    }
  });

  return app;
}

export function isPathInsideDirectory(
  filePath: string,
  directory: string,
): boolean {
  const relativePath = path.relative(
    path.resolve(directory),
    path.resolve(filePath),
  );
  return (
    relativePath === "" ||
    (!!relativePath &&
      !relativePath.startsWith("..") &&
      !path.isAbsolute(relativePath))
  );
}

/** Text formats the client build writes encoded siblings for. */
const ENCODED_ASSET_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".css",
  ".svg",
  ".json",
]);

/** Encoded siblings written by the client build, in order of preference. */
const ENCODED_SIBLINGS = [
  { encoding: "br", suffix: ".br" },
  { encoding: "gzip", suffix: ".gz" },
] as const;

/**
 * Open the encoded sibling this request accepts, or the file itself. Small
 * assets and older builds have no siblings. Null when it is not a file.
 */
async function openRepresentation(
  filePath: string,
  acceptEncoding: string | undefined,
) {
  if (acceptEncoding) {
    const accepted = new Map(
      parseAccept(acceptEncoding).map(({ type, q }) => [type.toLowerCase(), q]),
    );
    const quality = (encoding: string) =>
      accepted.get(encoding) ?? accepted.get("*") ?? 0;
    const candidates = ENCODED_SIBLINGS.filter(
      ({ encoding }) => quality(encoding) > 0,
    ).sort((a, b) => quality(b.encoding) - quality(a.encoding));
    for (const { encoding, suffix } of candidates) {
      const snapshot = await openMutableFileSnapshot(filePath + suffix).catch(
        (error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        },
      );
      if (snapshot) return { snapshot, encoding };
    }
  }
  const snapshot = await openMutableFileSnapshot(filePath);
  return snapshot && { snapshot, encoding: undefined };
}

/**
 * Get content type for a file extension.
 */
function getContentType(ext: string): string {
  const types: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".mjs": "application/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
    ".ttf": "font/ttf",
    ".eot": "application/vnd.ms-fontobject",
    ".map": "application/json",
  };

  return types[ext] || "application/octet-stream";
}

/** Check whether a path belongs to Vite's content-addressed asset namespace. */
export function isImmutableClientAssetPath(reqPath: string): boolean {
  // Vite owns this namespace and emits content-addressed names within it. Use
  // the build boundary itself instead of guessing which characters Rollup may
  // use in a hash token (current output includes mixed case and underscores).
  return /^\/assets\/[^/]+$/.test(reqPath);
}
