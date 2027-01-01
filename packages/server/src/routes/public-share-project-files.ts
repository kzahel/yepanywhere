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
import type {
  PublicShareRecord,
  PublicShareService,
} from "../services/PublicShareService.js";
import type { Message } from "../supervisor/types.js";
import { LOCAL_MEDIA_EXTENSIONS } from "./local-resource-policy.js";
import type { AdmittedFileIdentity } from "./mutable-file-cache.js";
import { createShownFileMemory } from "./public-share-shown-files.js";
import { canonicalizeManagedAttachmentPath } from "../uploads/attachmentAccess.js";
import {
  cachedLinkedSite,
  MAX_LINKED_DOCUMENT_BYTES,
  inspectAdmittedFile,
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
import { augmentPublicShareMessages } from "./public-share-augments.js";
import {
  openPublicShareMember,
  pendingShareMember,
} from "./public-share-delegation.js";
import {
  unescapeHtmlAttribute,
  visibleTranscriptFilePaths,
} from "./public-share-visible-files.js";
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

/** Share paths of the files this rendered, projected session shows. */
function collectPublicShareVisibleProjectFiles(
  session: AppSession,
  projectRoot: string,
  projectId: UrlProjectId,
  dataDir?: string,
): Set<string> {
  const files = new Set<string>();
  for (const path of visibleTranscriptFilePaths(session, projectId)) {
    const normalized = normalizePublicShareProjectFilePath(
      path,
      projectRoot,
      dataDir,
    );
    if (normalized) files.add(normalized);
  }
  return files;
}

/** Absolute paths of the media outside the project this session shows. */
function collectOutsideVisibleMedia(
  session: AppSession,
  projectRoot: string,
  projectId: UrlProjectId,
): Set<string> {
  const files = new Set<string>();
  for (const path of visibleTranscriptFilePaths(session, projectId)) {
    const outside = outsideProjectSharePath(path, projectRoot);
    if (outside && hasPublicShareExtension(outside, LOCAL_MEDIA_EXTENSIONS))
      files.add(outside);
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

/** The rows whose text could link one of these names, however escaped. */
function rowsThatCouldLink(
  session: AppSession,
  names: readonly string[],
): AppSession["messages"] {
  // Escapes only break a name at punctuation, or show as a percent sign.
  const needles = names.map((name) =>
    name
      .match(/[\p{L}\p{N}]+/gu)
      ?.reduce((longest, run) => (run.length > longest.length ? run : longest)),
  );
  return session.messages.filter((message) => {
    const text = JSON.stringify(message);
    return (
      text.includes("%") ||
      needles.some((needle) => needle === undefined || text.includes(needle))
    );
  });
}

/**
 * Whether a live share's current transcript shows the file, or shows a document
 * that embeds it. Only rows that could link it are rendered.
 */
async function liveTranscriptShowsFile(
  session: AppSession,
  relativePath: string,
  projectRoot: string,
  projectId: UrlProjectId,
  dataDir?: string,
): Promise<boolean> {
  const visibleFiles = async (names: readonly string[]) => {
    const messages = rowsThatCouldLink(session, names);
    await augmentPublicShareMessages(messages as Message[], projectId);
    return collectPublicShareVisibleProjectFiles(
      { ...session, messages },
      projectRoot,
      projectId,
      dataDir,
    );
  };

  if ((await visibleFiles([posix.basename(relativePath)])).has(relativePath)) {
    return true;
  }
  if (
    !hasPublicShareExtension(relativePath, PUBLIC_SHARE_MEDIA_ASSET_EXTENSIONS)
  ) {
    return false;
  }

  const sourcePaths = [
    ...(await visibleFiles(
      [...PUBLIC_SHARE_RENDER_SOURCE_EXTENSIONS].map((ext) => ext.slice(1)),
    )),
  ].filter((sourcePath) =>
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
    } catch {
      // An unreadable document embeds nothing; the others still count.
    }
  }
  return false;
}

/**
 * Whether a live share's current transcript itself shows this media file from
 * outside the project. What an in-project document embeds does not count.
 */
async function liveTranscriptShowsOutsideMedia(
  session: AppSession,
  outsidePath: string,
  projectRoot: string,
  projectId: UrlProjectId,
): Promise<boolean> {
  const messages = rowsThatCouldLink(session, [posix.basename(outsidePath)]);
  await augmentPublicShareMessages(messages as Message[], projectId);
  return collectOutsideVisibleMedia(
    { ...session, messages },
    projectRoot,
    projectId,
  ).has(outsidePath);
}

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
    async (path, document, keepUncached) => {
      if (!isPathInsideDirectory(path, root)) {
        const allowed =
          await deps.localFilePolicy?.resolveAllowedFilePath(path);
        return allowed
          ? inspectAdmittedFile(allowed, document, keepUncached)
          : null;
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
 * The absolute path a share request or transcript names outside the share's
 * project, normalized as a file share's walk names paths; null when it is not
 * absolute or is inside the project.
 */
function outsideProjectSharePath(
  rawPath: string,
  projectRoot: string,
): string | null {
  const { path: parsedPath } = parseLineColumn(rawPath);
  const flavor = getSharePathFlavor(projectRoot);
  if (!isAbsoluteSharePath(parsedPath, flavor)) return null;
  const absolutePath = resolveSharePath(parsedPath, "", flavor);
  return isPathInsideDirectory(absolutePath, projectRoot)
    ? null
    : absolutePath.replaceAll("\\", "/");
}

/** The file the local file policy admits now, for a read outside the project. */
async function admitOutsideFile(
  deps: PublicSharePublicRoutesDeps,
  outsidePath: string,
): Promise<{ admittedFile: AdmittedFileIdentity } | null> {
  const allowed =
    await deps.localFilePolicy?.resolveAllowedFilePath(outsidePath);
  return allowed?.ok ? { admittedFile: allowed.file.stats } : null;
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
      ...collectPublicShareVisibleProjectFiles(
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

function publicShareFileRawUrl(
  secret: string,
  relativePath: string,
  viewerId?: string,
  member?: string,
): string {
  const params = new URLSearchParams({ path: relativePath });
  if (member) params.set("member", member);
  if (viewerId) params.set("viewerId", viewerId);
  return `/public-api/shares/${encodeURIComponent(secret)}/files/raw?${params}`;
}

/**
 * What a live file share serves for the requested file: nothing unless its
 * linked site includes it, and outside the project, only the one file the
 * local file policy admits for that path.
 */
async function authorizeLinkedShareFile(
  deps: PublicSharePublicRoutesDeps,
  fileShare: PublicFileShareRecord,
  projectRoot: string,
  sharePath: string,
  outsidePath: string | null,
): Promise<{ admittedFile?: AdmittedFileIdentity } | null> {
  const flavor = getSharePathFlavor(projectRoot);
  const target =
    outsidePath ??
    resolveSharePath(projectRoot, sharePath, flavor).replaceAll("\\", "/");
  const site = await linkedFileShareSite(deps, fileShare, projectRoot);
  if (!site.files.some((file) => file.path === target)) return null;
  if (!outsidePath) return {};
  // A reused walk predates any policy change; the read must not.
  return await admitOutsideFile(deps, outsidePath);
}

/** Whether this viewer reads a stored snapshot rather than the live session. */
function readsSnapshot(
  deps: PublicSharePublicRoutesDeps,
  record: PublicShareRecord,
  viewerId: string | undefined,
): boolean {
  return (
    record.mode === "frozen" ||
    Boolean(
      viewerId && deps.publicShareService.hasViewerSnapshot(record, viewerId),
    )
  );
}

const shownFiles = createShownFileMemory();

/** Whether a live session's pages, newest first, show what `shows` looks for. */
async function liveSessionShows(
  deps: PublicSharePublicRoutesDeps,
  record: PublicShareRecord,
  path: string,
  shows: (session: AppSession) => Promise<boolean>,
): Promise<boolean> {
  // A player reads one file in many ranges; the same transcript need not be
  // rendered again for each.
  const memoryKey = [record.secretHash, record.member?.key ?? "", path];
  if (shownFiles.has(deps.publicShareService, memoryKey)) return true;
  // A link can move out of the initial window while its reader is still
  // looking at it. Follow only this member's server-issued page boundaries.
  // Bound the work even for a requested path that never appeared.
  const seen = new Set<string>();
  let page = await loadLivePublicShareResponse(deps, record);
  while (page) {
    if (await shows(page.session)) {
      shownFiles.add(deps.publicShareService, memoryKey);
      return true;
    }
    const cursor = page.share.history?.olderCursor;
    if (!cursor || seen.has(cursor) || seen.size >= 16) return false;
    seen.add(cursor);
    page = await loadLivePublicShareResponse(deps, record, {
      beforeMessageId: cursor,
    });
  }
  return false;
}

/** Whether the session presentation this viewer sees refers to the file. */
async function sessionShareAuthorizes(
  deps: PublicSharePublicRoutesDeps,
  record: PublicShareRecord,
  projectRoot: string,
  relativePath: string,
  viewerId: string | undefined,
): Promise<boolean> {
  if (readsSnapshot(deps, record, viewerId)) {
    const presentation = await deps.publicShareService.getFrozenPresentation(
      record,
      viewerId,
    );
    return presentation?.authorizedPaths.includes(relativePath) ?? false;
  }
  return await liveSessionShows(deps, record, relativePath, (session) =>
    liveTranscriptShowsFile(
      session,
      relativePath,
      projectRoot,
      record.source.projectId,
      deps.dataDir,
    ),
  );
}

/**
 * The media file outside the project a live session share's request names, or
 * null for one it never serves: a snapshot's, or a file that is not media.
 */
function outsideSessionMediaPath(
  deps: PublicSharePublicRoutesDeps,
  record: PublicShareRecord,
  rawPath: string,
  projectRoot: string,
  viewerId: string | undefined,
): string | null {
  if (readsSnapshot(deps, record, viewerId)) return null;
  const outsidePath = outsideProjectSharePath(rawPath, projectRoot);
  return outsidePath &&
    hasPublicShareExtension(outsidePath, LOCAL_MEDIA_EXTENSIONS)
    ? outsidePath
    : null;
}

/**
 * What a session share serves for the requested file. Media outside the
 * project needs both the transcript that shows it and the owner's file policy,
 * which is asked again on every read.
 */
async function authorizeSessionShareFile(
  deps: PublicSharePublicRoutesDeps,
  record: PublicShareRecord,
  projectRoot: string,
  sharePath: string,
  outsidePath: string | null,
  viewerId: string | undefined,
): Promise<{ admittedFile?: AdmittedFileIdentity } | null> {
  if (!outsidePath) {
    return (await sessionShareAuthorizes(
      deps,
      record,
      projectRoot,
      sharePath,
      viewerId,
    ))
      ? {}
      : null;
  }
  const shown = await liveSessionShows(deps, record, outsidePath, (session) =>
    liveTranscriptShowsOutsideMedia(
      session,
      outsidePath,
      projectRoot,
      record.source.projectId,
    ),
  );
  return shown ? await admitOutsideFile(deps, outsidePath) : null;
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
  if (raw) {
    const rangeHeaders: Record<string, string> = {};
    for (const name of ["Range", "If-Range"]) {
      const value = c.req.header(name);
      if (value !== undefined) rangeHeaders[name] = value;
    }
    if (rangeHeaders.Range) fileOptions.rangeHeaders = rangeHeaders;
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
  const grant = deps.publicShareService.getRecordBySecret(secret);
  const fileShare = grant
    ? null
    : deps.publicShareService.getFileRecordBySecret(secret);
  if (!grant && !fileShare) {
    return notFound(c);
  }
  const viewerId = c.req.query("viewerId");
  const memberKey = c.req.query("member");
  if (
    grant &&
    viewerId &&
    deps.publicShareService.isViewerDisconnected(grant, viewerId)
  ) {
    return notFound(c);
  }
  const record = grant
    ? await openPublicShareMember(deps, grant, viewerId, memberKey)
    : null;
  if (grant && record === undefined) return pendingShareMember(c);
  // A file share opens no other transcript, so it has no member to name.
  if (grant ? !record : memberKey !== undefined) {
    return notFound(c);
  }
  if (record) {
    const representationUnavailable = selectedRepresentationUnavailable(
      c,
      deps,
      record,
      viewerId,
    );
    if (representationUnavailable) return representationUnavailable;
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
  // Outside its project, named by absolute path, a live file share also serves
  // what its root links to, and a live session share the media it shows.
  let outsidePath: string | null = null;
  if (!relativePath) {
    outsidePath = record
      ? outsideSessionMediaPath(deps, record, rawPath, projectRoot, viewerId)
      : outsideProjectSharePath(rawPath, projectRoot);
  }
  const sharePath = relativePath ?? outsidePath;
  if (!sharePath) {
    return c.json({ error: "Invalid file path" }, 400);
  }

  let authorized: { admittedFile?: AdmittedFileIdentity } | null = null;
  if (fileShare) {
    authorized = await authorizeLinkedShareFile(
      deps,
      fileShare,
      projectRoot,
      sharePath,
      outsidePath,
    );
  } else if (record) {
    authorized = await authorizeSessionShareFile(
      deps,
      record,
      projectRoot,
      sharePath,
      outsidePath,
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
      ...authorized,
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
  body.rawUrl = publicShareFileRawUrl(secret, sharePath, viewerId, memberKey);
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
