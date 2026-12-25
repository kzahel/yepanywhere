import {
  LINKED_SITE_LIMITS,
  PUBLIC_SHARE_MEDIA_ASSET_EXTENSIONS,
  type AppSession,
  type FileContentResponse,
  type LinkedSite,
  type UrlProjectId,
  findLinkedReferences,
  linkedDocumentKind,
  parseLineColumn,
  resolveLinkedReference,
} from "@yep-anywhere/shared";
import { basename, dirname, extname, posix, win32 } from "node:path";
import type { Context } from "hono";
import { renderLocalFileLinkOpen } from "../augments/safe-markdown.js";
import { decodeProjectId } from "../projects/paths.js";
import type { PublicShareService } from "../services/PublicShareService.js";
import { canonicalizeManagedAttachmentPath } from "../uploads/attachmentAccess.js";
import {
  cachedLinkedSite,
  MAX_LINKED_DOCUMENT_BYTES,
  readLinkedDocument,
} from "../utils/linkedSiteCache.js";
import {
  openProjectRelativeFile,
  readFileHandleBounded,
} from "../utils/projectFileAccess.js";
import {
  loadLivePublicShareResponse,
  notFound,
  publicShareStoreUnavailable,
  selectedRepresentationUnavailable,
  type PublicSharePublicRoutesDeps,
  type PublicShareRoutesDeps,
} from "./public-share-access.js";
import { createUntrustedFileResponseHeaders } from "./untrusted-file-response.js";

const PUBLIC_SHARE_RENDER_SOURCE_EXTENSIONS = new Set([
  ".htm",
  ".html",
  ".markdown",
  ".md",
  ".mdx",
  ".qmd",
]);
const MAX_PUBLIC_SHARE_TRANSITIVE_SOURCE_BYTES = 1024 * 1024;

function parsePositiveIntegerQuery(
  value: string | undefined,
): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

type SharePathFlavor = "posix" | "windows";

function getSharePathFlavor(pathValue: string): SharePathFlavor {
  return /^[A-Za-z]:[\\/]/.test(pathValue) || pathValue.includes("\\")
    ? "windows"
    : "posix";
}

function isAbsoluteSharePath(
  pathValue: string,
  flavor: SharePathFlavor,
): boolean {
  return flavor === "windows"
    ? win32.isAbsolute(pathValue)
    : posix.isAbsolute(pathValue);
}

function normalizeSharePath(
  pathValue: string,
  flavor: SharePathFlavor,
): string {
  return flavor === "windows"
    ? win32.normalize(pathValue)
    : posix.normalize(pathValue.replaceAll("\\", "/"));
}

function resolveSharePath(
  basePath: string,
  pathValue: string,
  flavor: SharePathFlavor,
): string {
  return flavor === "windows"
    ? win32.resolve(basePath, pathValue)
    : posix.resolve(basePath, pathValue.replaceAll("\\", "/"));
}

function relativeSharePath(
  fromPath: string,
  toPath: string,
  flavor: SharePathFlavor,
): string {
  return flavor === "windows"
    ? win32.relative(fromPath, toPath)
    : posix.relative(fromPath, toPath);
}

function isPathInsideDirectory(filePath: string, directory: string): boolean {
  const flavor = getSharePathFlavor(directory);
  const relativePath = relativeSharePath(
    resolveSharePath(directory, "", flavor),
    resolveSharePath(filePath, "", flavor),
    flavor,
  );
  return (
    relativePath === "" ||
    (relativePath !== "" &&
      !relativePath.startsWith("..") &&
      !isAbsoluteSharePath(relativePath, flavor))
  );
}

export function normalizePublicShareProjectFilePath(
  rawPath: string,
  projectRoot: string,
  dataDir?: string,
): string | null {
  const { path: parsedPath } = parseLineColumn(rawPath);
  if (dataDir) {
    const attachmentPath = canonicalizeManagedAttachmentPath(
      parsedPath,
      dataDir,
    );
    if (attachmentPath) {
      return attachmentPath.replaceAll("\\", "/");
    }
  }
  const flavor = getSharePathFlavor(projectRoot);
  const normalizedRoot = resolveSharePath(projectRoot, "", flavor);

  if (isAbsoluteSharePath(parsedPath, flavor)) {
    const absolutePath = resolveSharePath(parsedPath, "", flavor);
    if (!isPathInsideDirectory(absolutePath, normalizedRoot)) {
      return null;
    }
    return relativeSharePath(normalizedRoot, absolutePath, flavor).replaceAll(
      "\\",
      "/",
    );
  }

  const normalized = normalizeSharePath(parsedPath, flavor);
  if (
    !normalized ||
    normalized === "." ||
    normalized.startsWith("..") ||
    isAbsoluteSharePath(normalized, flavor)
  ) {
    return null;
  }
  return normalized.replaceAll("\\", "/");
}

function collectStringValues(value: unknown): string[] {
  const strings: string[] = [];
  const stack: unknown[] = [value];
  const seen = new WeakSet<object>();

  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current === "string") {
      strings.push(current);
      continue;
    }
    if (!current || typeof current !== "object" || seen.has(current)) {
      continue;
    }
    seen.add(current);
    if (Array.isArray(current)) {
      stack.push(...current);
      continue;
    }
    stack.push(...Object.values(current));
  }

  return strings;
}

function decodeURIComponentSafe(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function hasPublicShareExtension(
  relativePath: string,
  extensions: ReadonlySet<string>,
): boolean {
  return extensions.has(extname(relativePath).toLowerCase());
}

function sanitizePathToken(value: string): string {
  return value
    .trim()
    .replace(/^<|>$/g, "")
    .replace(/[),.;!?]+$/g, "");
}

function normalizeMentionedProjectFilePath(
  rawPath: string,
  projectRoot: string,
  dataDir?: string,
): string | null {
  const sanitized = sanitizePathToken(rawPath);
  return sanitized
    ? normalizePublicShareProjectFilePath(sanitized, projectRoot, dataDir)
    : null;
}

function looksLikeAbsoluteOrHomePath(value: string): boolean {
  const trimmed = value.trim();
  return (
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    trimmed.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(trimmed)
  );
}

function collectPublicShareMentionedProjectFiles(
  session: AppSession,
  projectRoot: string,
  projectId: UrlProjectId,
  dataDir?: string,
): Set<string> {
  const files = new Set<string>();
  const flavor = getSharePathFlavor(projectRoot);
  const normalizedRoot = resolveSharePath(projectRoot, "", flavor).replace(
    /[\\/]+$/,
    "",
  );
  const rootPattern = new RegExp(
    `${escapeRegExp(normalizedRoot)}/[^\\s"'<>)]*\\.[A-Za-z0-9]+(?::\\d+)?`,
    "g",
  );
  const localApiPattern =
    /(?:https?:\/\/[^\s"'<>)]*)?\/api\/local-(?:file|image)\?[^\s"'<>)]*/g;
  const projectFilePattern =
    /(?:https?:\/\/[^\s"'<>)]*)?\/projects\/([^/\s"'<>]+)\/file\?[^\s"'<>)]*/g;
  const relativePathPattern =
    /(?:^|[\s([`'"])([A-Za-z0-9_.@/-]+\.[A-Za-z0-9]{1,16})(?::\d+)?/gi;

  const addPath = (rawPath: string | null) => {
    if (!rawPath) {
      return;
    }
    const normalized = normalizeMentionedProjectFilePath(
      rawPath,
      projectRoot,
      dataDir,
    );
    if (normalized) {
      files.add(normalized);
    }
  };

  for (const value of collectStringValues(session)) {
    const decoded = decodeURIComponentSafe(value);
    const textVariants =
      decoded && decoded !== value ? [value, decoded] : [value];
    for (const text of textVariants) {
      if (looksLikeAbsoluteOrHomePath(text)) {
        addPath(text);
      }
      for (const match of text.matchAll(rootPattern)) {
        addPath(match[0] ?? null);
      }
      for (const match of text
        .replaceAll("&amp;", "&")
        .matchAll(localApiPattern)) {
        try {
          const url = new URL(match[0] ?? "", "http://share.local");
          addPath(url.searchParams.get("path"));
        } catch {
          // Ignore malformed URL-looking substrings.
        }
      }
      for (const match of text
        .replaceAll("&amp;", "&")
        .matchAll(projectFilePattern)) {
        const rawProjectId = match[1];
        const matchedProjectId = rawProjectId
          ? decodeURIComponentSafe(rawProjectId)
          : null;
        if (matchedProjectId !== projectId) {
          continue;
        }
        try {
          const url = new URL(match[0] ?? "", "http://share.local");
          addPath(url.searchParams.get("path"));
        } catch {
          // Ignore malformed URL-looking substrings.
        }
      }
      for (const match of text.matchAll(relativePathPattern)) {
        addPath(match[1] ?? null);
      }
    }
  }

  return files;
}

function extractLocalRenderReferences(content: string): string[] {
  const references = new Set<string>();
  const markdownLinkPattern =
    /!?\[[^\]]*]\(\s*<?([^)\s>]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
  const htmlReferencePattern = /\b(?:href|src)\s*=\s*["']([^"']+)["']/gi;
  const cssUrlPattern = /\burl\(\s*["']?([^"')]+)["']?\s*\)/gi;

  for (const pattern of [
    markdownLinkPattern,
    htmlReferencePattern,
    cssUrlPattern,
  ]) {
    for (const match of content.matchAll(pattern)) {
      if (match[1]) {
        references.add(match[1]);
      }
    }
  }

  return Array.from(references);
}

function normalizeRenderReferencePath(
  rawReference: string,
  sourceRelativePath: string,
  projectRoot: string,
  projectId: UrlProjectId,
): string | null {
  const reference = sanitizePathToken(rawReference).replaceAll("&amp;", "&");
  if (!reference || reference.startsWith("#")) {
    return null;
  }

  try {
    const url = new URL(reference, "http://share.local");
    if (url.origin !== "http://share.local") {
      return null;
    }
    if (
      url.pathname === "/api/local-file" ||
      url.pathname === "/api/local-image"
    ) {
      return normalizeMentionedProjectFilePath(
        url.searchParams.get("path") ?? "",
        projectRoot,
      );
    }
    const projectFileMatch = /^\/projects\/([^/]+)\/file$/.exec(url.pathname);
    if (projectFileMatch?.[1]) {
      const matchedProjectId = decodeURIComponentSafe(projectFileMatch[1]);
      if (matchedProjectId !== projectId) {
        return null;
      }
      return normalizeMentionedProjectFilePath(
        url.searchParams.get("path") ?? "",
        projectRoot,
      );
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(reference)) {
      return null;
    }
  } catch {
    if (/^[a-z][a-z0-9+.-]*:/i.test(reference)) {
      return null;
    }
  }

  const pathOnly = reference.split(/[?#]/, 1)[0] ?? "";
  if (!pathOnly) {
    return null;
  }
  if (pathOnly.startsWith("/")) {
    return normalizeMentionedProjectFilePath(pathOnly, projectRoot);
  }

  const flavor = getSharePathFlavor(projectRoot);
  const sourceDir = dirname(
    resolveSharePath(projectRoot, sourceRelativePath, flavor),
  );
  return normalizeMentionedProjectFilePath(
    resolveSharePath(sourceDir, pathOnly, flavor),
    projectRoot,
  );
}

async function readPublicShareRenderSource(
  projectRoot: string,
  relativePath: string,
): Promise<string | null> {
  const opened = await openProjectRelativeFile(projectRoot, relativePath);
  if (!opened) return null;
  try {
    if (opened.stats.size > MAX_PUBLIC_SHARE_TRANSITIVE_SOURCE_BYTES) {
      return null;
    }
    const content = await readFileHandleBounded(
      opened.handle,
      MAX_PUBLIC_SHARE_TRANSITIVE_SOURCE_BYTES,
    );
    return content?.toString("utf8") ?? null;
  } finally {
    await opened.handle.close();
  }
}

async function publicShareSessionMentionsRenderAsset(
  session: AppSession,
  relativePath: string,
  projectRoot: string,
  projectId: UrlProjectId,
  dataDir?: string,
): Promise<boolean> {
  if (
    !hasPublicShareExtension(relativePath, PUBLIC_SHARE_MEDIA_ASSET_EXTENSIONS)
  ) {
    return false;
  }

  const sourcePaths = Array.from(
    collectPublicShareMentionedProjectFiles(
      session,
      projectRoot,
      projectId,
      dataDir,
    ),
  ).filter((sourcePath) =>
    hasPublicShareExtension(sourcePath, PUBLIC_SHARE_RENDER_SOURCE_EXTENSIONS),
  );

  for (const sourcePath of sourcePaths.slice(0, 50)) {
    try {
      const content = await readPublicShareRenderSource(
        projectRoot,
        sourcePath,
      );
      if (content === null) continue;
      for (const reference of extractLocalRenderReferences(content)) {
        if (
          normalizeRenderReferencePath(
            reference,
            sourcePath,
            projectRoot,
            projectId,
          ) === relativePath
        ) {
          return true;
        }
      }
    } catch {}
  }

  return false;
}

type PublicSessionShareRecord = NonNullable<
  ReturnType<PublicShareService["getRecordBySecret"]>
>;

type PublicFileShareRecord = NonNullable<
  ReturnType<PublicShareService["getFileRecordBySecret"]>
>;

/**
 * Everything a live file share's root links to (`walkLinkedSite`), which is
 * exactly what the share authorizes. A target inside the share's project is
 * opened as the share opens project files; one outside it must also pass the
 * local file policy, and without that policy nothing outside is served.
 */
async function linkedFileShareSite(
  deps: PublicSharePublicRoutesDeps,
  fileShare: PublicFileShareRecord,
  projectRoot: string,
): Promise<LinkedSite> {
  const flavor = getSharePathFlavor(projectRoot);
  const root = resolveSharePath(projectRoot, "", flavor);
  return await cachedLinkedSite(
    "public-file-share",
    resolveSharePath(root, fileShare.path, flavor).replaceAll("\\", "/"),
    async (path, document) => {
      if (!isPathInsideDirectory(path, root)) {
        const allowed =
          await deps.localFilePolicy?.resolveAllowedFilePath(path);
        if (!allowed?.ok) return null;
        return document
          ? await readLinkedDocument(
              allowed.file.resolvedPath,
              allowed.file.stats.size,
            )
          : {};
      }
      const opened = await openProjectRelativeFile(
        root,
        relativeSharePath(root, resolveSharePath(path, "", flavor), flavor),
      );
      if (!opened) return null;
      try {
        if (!opened.stats.isFile()) return null;
        if (!document || opened.stats.size > MAX_LINKED_DOCUMENT_BYTES)
          return {};
        const content = await readFileHandleBounded(
          opened.handle,
          MAX_LINKED_DOCUMENT_BYTES,
        );
        return content ? { content: content.toString("utf8") } : {};
      } finally {
        await opened.handle.close();
      }
    },
  );
}

/**
 * The absolute path a file share request names outside the share's project,
 * normalized as its walk names paths; null when it is not absolute.
 */
function outsideProjectSharePath(
  rawPath: string,
  projectRoot: string,
): string | null {
  const { path: parsedPath } = parseLineColumn(rawPath);
  const flavor = getSharePathFlavor(projectRoot);
  return isAbsoluteSharePath(parsedPath, flavor)
    ? resolveSharePath(parsedPath, "", flavor).replaceAll("\\", "/")
    : null;
}

export function buildDirectPublicSharePresentation(
  session: AppSession,
  projectRoot: string,
  projectId: UrlProjectId,
  dataDir?: string,
): { version: 1; authorizedPaths: string[] } {
  return {
    version: 1,
    authorizedPaths: [
      ...collectPublicShareMentionedProjectFiles(
        session,
        projectRoot,
        projectId,
        dataDir,
      ),
    ].sort(),
  };
}

export async function extendPublicSharePresentationFromProjectRoot(
  directPresentation: { version: 1; authorizedPaths: string[] },
  capturedRoot: string,
  projectId: UrlProjectId,
  projectRoot: string,
  captureFile: (relativePath: string) => Promise<void>,
): Promise<{ version: 1; authorizedPaths: string[] }> {
  const authorizedPaths = new Set(directPresentation.authorizedPaths);
  const limit = authorizedPaths.size + LINKED_SITE_LIMITS.maxFiles;
  let documents = 0;
  // Set iteration visits newly reached paths in discovery order, once each.
  for (const sourcePath of authorizedPaths) {
    if (
      documents >= LINKED_SITE_LIMITS.maxDocuments ||
      authorizedPaths.size >= limit
    )
      break;
    const kind = linkedDocumentKind(sourcePath);
    if (!kind) continue;
    await captureFile(sourcePath);
    const content = await readPublicShareRenderSource(capturedRoot, sourcePath);
    if (content === null) continue;
    documents++;
    for (const reference of findLinkedReferences(content, kind)) {
      const normalized = reference.startsWith("/")
        ? normalizeRenderReferencePath(
            reference,
            sourcePath,
            projectRoot,
            projectId,
          )
        : resolveLinkedReference(`/${sourcePath}`, "/", reference)?.slice(1);
      if (normalized) authorizedPaths.add(normalized);
      if (authorizedPaths.size >= limit) break;
    }
  }
  return {
    version: 1,
    authorizedPaths: [...authorizedPaths].sort(),
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function publicShareFileRawUrl(
  secret: string,
  relativePath: string,
  viewerId?: string,
): string {
  const params = new URLSearchParams({ path: relativePath });
  if (viewerId) params.set("viewerId", viewerId);
  return `/public-api/shares/${encodeURIComponent(secret)}/files/raw?${params}`;
}

/** Whether a live file share's linked site includes the requested file. */
async function linkedFileShareAuthorizes(
  deps: PublicSharePublicRoutesDeps,
  fileShare: PublicFileShareRecord,
  projectRoot: string,
  sharePath: string,
  outsidePath: string | null,
): Promise<boolean> {
  const flavor = getSharePathFlavor(projectRoot);
  const target =
    outsidePath ??
    resolveSharePath(projectRoot, sharePath, flavor).replaceAll("\\", "/");
  return (
    (await linkedFileShareSite(deps, fileShare, projectRoot)).files.some(
      (file) => file.path === target,
    ) &&
    // A reused walk predates any policy change; the read must not.
    (!outsidePath ||
      (await deps.localFilePolicy?.resolveAllowedFilePath(outsidePath))?.ok ===
        true)
  );
}

/** Whether the session presentation this viewer sees refers to the file. */
async function sessionShareAuthorizes(
  deps: PublicSharePublicRoutesDeps,
  record: PublicSessionShareRecord,
  projectRoot: string,
  relativePath: string,
  viewerId: string | undefined,
): Promise<boolean> {
  const viewerHasSnapshot = Boolean(
    viewerId && deps.publicShareService.hasViewerSnapshot(record, viewerId),
  );
  if (record.mode === "frozen" || viewerHasSnapshot) {
    const presentation = await deps.publicShareService.getFrozenPresentation(
      record,
      viewerId,
    );
    return presentation?.authorizedPaths.includes(relativePath) ?? false;
  }
  const shareResponse = await loadLivePublicShareResponse(deps, record);
  if (!shareResponse) return false;
  const directPresentation = buildDirectPublicSharePresentation(
    shareResponse.session,
    projectRoot,
    record.source.projectId,
    deps.dataDir,
  );
  return (
    directPresentation.authorizedPaths.includes(relativePath) ||
    (await publicShareSessionMentionsRenderAsset(
      shareResponse.session,
      relativePath,
      projectRoot,
      record.source.projectId,
      deps.dataDir,
    ))
  );
}

/** The read a viewer's query asks for, before any root is chosen. */
function projectFileReadOptions(
  c: Context,
  raw: boolean,
): Parameters<NonNullable<PublicShareRoutesDeps["fetchProjectFile"]>>[2] {
  const lineNumber = parsePositiveIntegerQuery(c.req.query("line"));
  const lineEnd = parsePositiveIntegerQuery(c.req.query("lineEnd"));
  const fileOptions: Parameters<
    NonNullable<PublicShareRoutesDeps["fetchProjectFile"]>
  >[2] = {
    download: c.req.query("download") === "true",
    highlight: c.req.query("highlight") === "true",
    raw,
  };
  if (lineNumber !== undefined) {
    fileOptions.lineNumber = lineNumber;
  }
  if (lineEnd !== undefined) {
    fileOptions.lineEnd = lineEnd;
  }
  if (c.req.query("view") === "range") {
    fileOptions.viewMode = "range";
  }
  return fileOptions;
}

export async function servePublicShareProjectFile(
  c: Context,
  deps: PublicSharePublicRoutesDeps,
  options: { raw: boolean },
): Promise<Response> {
  if (!(deps.getPublicSharesEnabled?.() ?? false)) {
    return notFound(c);
  }
  const unavailable = publicShareStoreUnavailable(c, deps);
  if (unavailable) return unavailable;
  if (!deps.fetchProjectFile) {
    return notFound(c);
  }

  const secret = c.req.param("secret");
  if (!secret) {
    return notFound(c);
  }
  const record = deps.publicShareService.getRecordBySecret(secret);
  const fileShare = record
    ? null
    : deps.publicShareService.getFileRecordBySecret(secret);
  if (!record && !fileShare) {
    return notFound(c);
  }
  const viewerId = c.req.query("viewerId");
  if (record) {
    const representationUnavailable = selectedRepresentationUnavailable(
      c,
      deps,
      record,
      viewerId,
    );
    if (representationUnavailable) return representationUnavailable;
    if (
      viewerId &&
      deps.publicShareService.isViewerDisconnected(record, viewerId)
    ) {
      return notFound(c);
    }
  }

  const projectId = record?.source.projectId ?? fileShare!.projectId;
  let projectRoot: string;
  try {
    projectRoot = decodeProjectId(projectId);
  } catch {
    return notFound(c);
  }

  const rawPath = c.req.query("path");
  if (!rawPath) {
    return c.json({ error: "Missing path parameter" }, 400);
  }
  const relativePath = normalizePublicShareProjectFilePath(
    rawPath,
    projectRoot,
    record ? deps.dataDir : undefined,
  );
  // A live file share also serves what its root links to outside its
  // project, named by absolute path.
  const outsidePath =
    !relativePath && fileShare
      ? outsideProjectSharePath(rawPath, projectRoot)
      : null;
  const sharePath = relativePath ?? outsidePath;
  if (!sharePath) {
    return c.json({ error: "Invalid file path" }, 400);
  }

  let authorized = false;
  if (fileShare) {
    authorized = await linkedFileShareAuthorizes(
      deps,
      fileShare,
      projectRoot,
      sharePath,
      outsidePath,
    );
  } else if (record && relativePath) {
    authorized = await sessionShareAuthorizes(
      deps,
      record,
      projectRoot,
      relativePath,
      viewerId,
    );
  }
  if (!authorized) {
    return notFound(c);
  }

  const fileOptions = projectFileReadOptions(c, options.raw);
  const attachmentPath =
    deps.dataDir && relativePath
      ? canonicalizeManagedAttachmentPath(relativePath, deps.dataDir)
      : null;
  const frozenProjectRoot =
    !record || attachmentPath
      ? undefined
      : await deps.publicShareService.getFrozenProjectRoot(record, viewerId);
  // An outside target is read as the one file of its own folder.
  const readRoot = outsidePath ? dirname(outsidePath) : frozenProjectRoot;
  const response = await deps.fetchProjectFile(
    projectId,
    outsidePath ? basename(outsidePath) : sharePath,
    {
      ...fileOptions,
      ...(readRoot ? { projectRoot: readRoot } : {}),
    },
  );

  if (options.raw) {
    const headers = createUntrustedFileResponseHeaders({
      baseHeaders: response.headers,
      filePath: sharePath,
    });
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, {
      headers,
      status: response.status,
      statusText: response.statusText,
    });
  }

  if (!response.ok) {
    return response;
  }

  const body = (await response.json()) as FileContentResponse;
  body.rawUrl = publicShareFileRawUrl(secret, sharePath, viewerId);
  if (outsidePath && body.renderedMarkdownHtml) {
    body.renderedMarkdownHtml = restateStandInProjectLinks(
      body.renderedMarkdownHtml,
      dirname(outsidePath),
    );
  }
  c.header("Cache-Control", "no-store");
  return c.json(body);
}

/**
 * An outside target is read with its own folder standing in as the project,
 * so the project-file links rendered in it name paths relative to that
 * folder, under the share's project id. Restate each as the local-file link
 * the renderer gives a file outside any project, by absolute path, which a
 * live file share's viewer resolves against its own grant. Private inline-code
 * links stay as they are; the viewer shows those as plain code.
 */
function restateStandInProjectLinks(html: string, folder: string): string {
  return html.replace(
    /<a [^>]*data-ya-resource="project-file"[^>]*>/g,
    (tag) => {
      if (tag.includes('data-ya-private-project-file-link="true"')) return tag;
      const attribute = (name: string) => {
        const value = new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1];
        return value === undefined ? undefined : unescapeHtmlAttribute(value);
      };
      const relativePath = attribute("data-ya-path");
      if (!relativePath) return tag;
      const lineNumber = Number(attribute("data-ya-line")) || undefined;
      const columnNumber = Number(attribute("data-ya-column")) || undefined;
      return renderLocalFileLinkOpen(
        {
          filePath: posix.join(folder, relativePath),
          ...(lineNumber ? { lineNumber } : {}),
          ...(columnNumber ? { columnNumber } : {}),
        },
        { renderMarkdown: /\.(?:md|markdown|qmd)$/i.test(relativePath) },
      );
    },
  );
}

function unescapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#039;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}
