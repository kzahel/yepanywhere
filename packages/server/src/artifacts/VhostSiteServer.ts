import { type FileHandle, realpath, stat } from "node:fs/promises";
import { basename, extname, resolve } from "node:path";
import { type LinkedSite, linkedDocumentKind } from "@yep-anywhere/shared";
import { getMimeType } from "hono/utils/mime";
import { renderMarkdownFilePreview } from "../augments/markdown-file-preview.js";
import { renderMarkdownDocument } from "../routes/local-file.js";
import {
  isPathInsideDirectory,
  type LocalResourcePathPolicy,
  type SettledResourcePathPolicy,
} from "../routes/local-resource-policy.js";
import { openAdmittedFileSnapshot } from "../routes/mutable-file-cache.js";
import {
  cachedLinkedSite,
  MAX_LINKED_DOCUMENT_BYTES,
  readLinkedDocument,
} from "../utils/linkedSiteCache.js";
import { fileBytesResponse } from "./fileResponse.js";
import type { ArtifactVhostSite } from "./vhosts.js";

const MAX_FILE_BYTES = 64 * 1024 * 1024;

function text(body: string, status: number): Response {
  return new Response(body, {
    status,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

/** Request path segments, or null for any traversal, hidden or encoded escape. */
function requestSegments(pathname: string): string[] | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\\") || decoded.includes("\0")) return null;
  const segments = decoded.split("/").filter(Boolean);
  return segments.some((part) => part === ".." || part.startsWith("."))
    ? null
    : segments;
}

async function canonicalWithin(
  candidate: string,
  root: string,
): Promise<string | null> {
  try {
    const canonical = await realpath(candidate);
    return canonical === root || isPathInsideDirectory(canonical, root)
      ? canonical
      : null;
  } catch (error) {
    if (
      ["ENOENT", "ENOTDIR"].includes(
        (error as NodeJS.ErrnoException).code ?? "",
      )
    )
      return null;
    throw error;
  }
}

/**
 * Serve one request for a file or directory vhost, reading current contents.
 * A file answers at `/` and at every URL of the files it links to,
 * transitively (`linkedVhostSite`); a Markdown file opened as a page is
 * rendered, and `?raw` gives its bytes. A directory serves the files under
 * it, `index.html` for a folder. Every served path must also pass the local
 * file policy, settled because the reader is no YA principal. Access was
 * decided by the caller.
 */
export async function serveVhostSite(
  request: Request,
  site: ArtifactVhostSite,
  policy: SettledResourcePathPolicy,
): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    return text("Read only", 405);
  const url = new URL(request.url);
  let root: string;
  try {
    root = await realpath(site.path);
  } catch {
    return text("This address has nothing to serve", 404);
  }
  if (
    site.projectRoot &&
    root !== site.projectRoot &&
    !isPathInsideDirectory(root, site.projectRoot)
  )
    return text("File is outside this project", 403);
  const rootStats = await stat(root);
  const directoryRoot = rootStats.isDirectory() ? root : null;
  let target: string | null;
  if (directoryRoot) {
    const segments = requestSegments(url.pathname);
    if (!segments) return text("Invalid path", 400);
    target = await canonicalWithin(resolve(root, ...segments), root);
    if (target && (await stat(target)).isDirectory()) {
      // Even a redirect says the folder exists.
      const folder = await policy.resolveAllowedDirectory(target);
      if (!folder.ok) return text(folder.error, folder.status);
      if (
        folder.directory !== root &&
        !isPathInsideDirectory(folder.directory, root)
      )
        return text("Not found", 404);
      // Relative asset URLs resolve against the folder only with its slash.
      if (!url.pathname.endsWith("/"))
        return new Response(null, {
          status: 308,
          headers: { Location: `${url.pathname}/${url.search}` },
        });
      target = await canonicalWithin(
        resolve(folder.directory, "index.html"),
        root,
      );
    }
  } else {
    let pathname: string;
    try {
      pathname = decodeURIComponent(url.pathname);
    } catch {
      return text("Invalid path", 400);
    }
    if (pathname.includes("\\") || pathname.includes("\0"))
      return text("Invalid path", 400);
    target =
      (await linkedVhostSite(root, policy, site.projectRoot)).urls.get(
        pathname.replace(/\/{2,}/g, "/"),
      ) ?? null;
  }
  if (!target) return text("Not found", 404);
  const allowed = await policy.resolveAllowedFilePath(target);
  if (!allowed.ok) return text(allowed.error, allowed.status);
  // The policy may have waited, and answers for what the path names now.
  const { resolvedPath } = allowed.file;
  if (directoryRoot && !isPathInsideDirectory(resolvedPath, directoryRoot))
    return text("Not found", 404);
  if (
    site.projectRoot &&
    !isPathInsideDirectory(resolvedPath, site.projectRoot)
  )
    return text("File is outside this project", 403);
  const snapshot = await openAdmittedFileSnapshot(allowed.file);
  if (!snapshot) return text("Not found", 404);
  // A linked file keeps the type of the name it was linked by.
  const named = directoryRoot ? resolvedPath : target;
  if (
    linkedDocumentKind(named) === "markdown" &&
    opensAsPage(request, url) &&
    snapshot.stats.size <= MAX_LINKED_DOCUMENT_BYTES
  )
    return renderedMarkdownPage(request, resolvedPath, snapshot.handle, url);
  if (snapshot.stats.size > MAX_FILE_BYTES) {
    await snapshot.handle.close();
    return text("File exceeds 64 MiB", 413);
  }
  const mime =
    linkedDocumentKind(named) === "markdown"
      ? "text/plain; charset=utf-8"
      : (getMimeType(named) ?? "application/octet-stream");
  return fileBytesResponse(request, snapshot.handle, snapshot.stats, mime);
}

/** A browser navigation rather than a script's fetch or a `?raw` request. */
function opensAsPage(request: Request, url: URL): boolean {
  if (url.searchParams.has("raw")) return false;
  const destination = request.headers.get("sec-fetch-dest");
  return destination
    ? destination === "document"
    : (request.headers.get("accept") ?? "").includes("text/html");
}

async function renderedMarkdownPage(
  request: Request,
  path: string,
  handle: FileHandle,
  url: URL,
): Promise<Response> {
  let markdown: string;
  try {
    markdown = await handle.readFile("utf8");
  } finally {
    await handle.close();
  }
  const body = await renderMarkdownFilePreview(
    markdown,
    {
      siteRelativeReferences: true,
      quartoMarkdown: extname(path).toLowerCase() === ".qmd",
    },
    1,
    null,
    "full",
  );
  const html = renderMarkdownDocument(
    basename(path),
    body,
    `${url.pathname}?raw=1`,
    undefined,
  );
  return new Response(request.method === "HEAD" ? null : html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

/**
 * What a file vhost rooted at `rootPath` serves: everything the file links
 * to, transitively, that the local file policy admits. An owner's view of the
 * list may come from retained projects, so it is kept apart from the one
 * readers are served from.
 */
export async function linkedVhostSite(
  rootPath: string,
  policy: Pick<
    LocalResourcePathPolicy | SettledResourcePathPolicy,
    "discovery" | "resolveAllowedFilePath"
  >,
  projectRoot?: string,
): Promise<LinkedSite> {
  return cachedLinkedSite(
    `vhost:${policy.discovery}:${projectRoot ?? ""}`,
    rootPath,
    async (path, document) => {
      const allowed = await policy.resolveAllowedFilePath(path);
      if (!allowed.ok) return null;
      const { resolvedPath, stats } = allowed.file;
      if (projectRoot && !isPathInsideDirectory(resolvedPath, projectRoot))
        return null;
      return document ? await readLinkedDocument(resolvedPath, stats.size) : {};
    },
  );
}
