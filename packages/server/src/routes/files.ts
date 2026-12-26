import type { Dirent, Stats } from "node:fs";
import { type FileHandle, readdir, realpath, stat } from "node:fs/promises";
import { dirname, extname, join } from "node:path";
import {
  type FileContentResponse,
  type FolderEntry,
  type FolderListingResponse,
  isUrlProjectId,
  type PatchHunk,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { type Context, Hono } from "hono";
import { isLimitedRequest } from "../auth/principal.js";
import { computeEditAugment } from "../augments/edit-augments.js";
import { renderMarkdownFilePreview } from "../augments/markdown-file-preview.js";
import { highlightFile } from "../highlighting/index.js";
import { linkifyProjectPaths } from "../augments/project-path-links.js";
import { getLogger } from "../logging/logger.js";
import { getProjectPathIndex } from "../projects/projectPathIndex.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { findFileProject } from "../projects/worktree-file-folder.js";
import type { Project } from "../supervisor/types.js";
import { openProjectRelativeFile } from "../utils/projectFileAccess.js";
import { readDuckDbCatalog, readDuckDbRows } from "./duckdb-catalog.js";
import { collectEmbeddedMarkdownMedia } from "./embedded-markdown-media.js";
import {
  getMimeType,
  isSniffableUnknownTextCandidate,
  isTextFile,
} from "./file-content-types.js";
import {
  type FileReadSource,
  isSniffedTextFile,
  type LineRange,
  MAX_TARGET_WINDOW_SIZE,
  readExactTextRange,
  readTargetedTextWindow,
  readUtf8Bounded,
  sliceContentToRange,
  type TextContentSlice,
  truncateUtf8,
} from "./file-text-ranges.js";
import {
  createLocalResourcePathPolicy,
  type LocalResourcePathPolicy,
} from "./local-resource-policy.js";
import {
  type AdmittedFileIdentity,
  createMutableFileCacheMetadata,
  createMutableFileResponse,
  mutableFileCacheHeaders,
  isSameFile,
  type MutableFileOpener,
  openMutableFileSnapshot,
} from "./mutable-file-cache.js";
import {
  FILE_NOT_FOUND,
  isPathInsideDirectory,
  OUTSIDE_ALLOWED_FOLDERS,
  refusesHostPath,
  resolveFilePath,
} from "./project-file-paths.js";
import { createUntrustedFileResponseHeaders } from "./untrusted-file-response.js";

/** The file routes need a project's folder, and the policy its allow-set. */
interface FilesProjectSource
  extends Pick<ProjectScanner, "isHiddenProjectPath" | "listProjects"> {
  getProject(
    ...lookup: Parameters<ProjectScanner["getProject"]>
  ): Promise<Pick<Project, "path"> | null>;
}

export interface FilesDeps {
  scanner: FilesProjectSource;
  /**
   * Allowed (non-project) prefixes for absolute/`~` paths. When provided, the
   * absolute-path branch is gated through the shared file-access policy (the
   * same allow-set the media doors enforce). Relative in-project paths are
   * always project-scoped regardless. Omitted = no scoping (test/embedding).
   */
  allowedPaths?: string[] | (() => string[]);
  /** Whether scanned project paths are part of the allow-set (default: true). */
  includeProjects?: () => boolean;
  /** Fail closed unless relative project files can remain descriptor-bound. */
  strictProjectFileAccess?: boolean;
  /**
   * With strict access, serve only this file: the one a policy admitted before
   * the request was opened. A name repointed since is not found.
   */
  admittedFile?: AdmittedFileIdentity;
  /** File opener used to bind mutable response metadata and bytes. */
  openFile?: MutableFileOpener;
}

const OUTSIDE_ALLOWED_FOLDERS_MESSAGE = "Path is outside allowed folders";

/** Maximum text file size to include content inline (100MB) */
const MAX_INLINE_SIZE = 100 * 1024 * 1024;
/** Syntax highlighting stays bounded (1MB) */
const MAX_HIGHLIGHT_SIZE = 1024 * 1024;
// Self-contained HTML documents carry embedded assets, unlike source previews.
const MAX_INLINE_HTML_SIZE = 200 * 1024 * 1024;

function parsePositiveIntegerQuery(
  value: string | undefined,
): number | undefined {
  if (!value) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function getLineRange(
  lineNumber: number | undefined,
  lineEnd: number | undefined,
): LineRange | null {
  if (lineNumber === undefined) {
    return null;
  }
  return {
    end: Math.max(lineNumber, lineEnd ?? lineNumber),
    start: lineNumber,
  };
}

/** Most entries one folder listing returns; the rest are reported truncated. */
const MAX_FOLDER_LISTING_ENTRIES = 2000;

/**
 * One listed entry, classified after following a symlink so a linked folder
 * reads as a folder. Whether the target may be opened is decided again when it
 * is listed or read, by the same containment check as any other path. With a
 * `confinedRoot`, a link leaving it says nothing about its target.
 */
async function describeFolderEntry(
  folder: string,
  name: string,
  confinedRoot?: string,
): Promise<FolderEntry> {
  try {
    const target = await realpath(join(folder, name));
    if (confinedRoot && !isPathInsideDirectory(target, confinedRoot)) {
      return { name, kind: "other" };
    }
    const stats = await stat(target);
    const modifiedAt = Math.round(stats.mtimeMs);
    if (stats.isDirectory()) return { name, kind: "folder", modifiedAt };
    if (stats.isFile()) {
      return { name, kind: "file", size: stats.size, modifiedAt };
    }
  } catch {
    // A dangling link or an entry removed since readdir.
  }
  return { name, kind: "other" };
}

interface DeferredFilePathDiscovery {
  html: string;
  projectId: string;
  projectPath: string;
  resolveAbsoluteFilePaths?: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  selfAbsolutePath: string;
  selfRelativePath: string;
}

function scheduleFilePathDiscovery({
  html,
  projectId,
  projectPath,
  resolveAbsoluteFilePaths,
  selfAbsolutePath,
  selfRelativePath,
}: DeferredFilePathDiscovery): void {
  const handle = setImmediate(() => {
    void (async () => {
      const index = await getProjectPathIndex(projectPath);
      try {
        await linkifyProjectPaths(html, {
          projectId,
          projectPath,
          index,
          resolveAbsoluteFilePaths,
          selfAbsolutePath,
          selfRelativePath,
        });
      } finally {
        index.release();
      }
    })().catch((error: unknown) => {
      getLogger().debug(
        { error, projectId, selfRelativePath },
        "FILE_VIEWER_PATH_DISCOVERY: deferred annotation failed",
      );
    });
  });
  handle.unref();
}

type FileViewMode = "full" | "range";

/** The parts of a file read's query that choose what of the file it returns. */
interface FileViewRequest {
  highlight: boolean;
  viewMode: FileViewMode;
  requestedRange: LineRange | null;
}

/** An authorized file whose text one response describes. */
interface ViewedTextFile {
  projectId: UrlProjectId;
  projectRoot: string;
  relativePath: string;
  filePath: string;
  size: number;
  readSource: FileReadSource;
  /** Undefined when this reader must not learn which host files exist. */
  hostLinkPolicy?: LocalResourcePathPolicy;
  strictProjectFileAccess: boolean;
}

type InlineTextSlice = Omit<TextContentSlice, "endLine"> & { endLine?: number };

interface InlineText {
  slice: InlineTextSlice;
  /** The whole file, when it fits inline. */
  fullContent: string | undefined;
}

/**
 * A targeted link into a file past the highlight bound gets a window around
 * its target, which the bounded highlighting can still cover.
 */
function inlineSizeLimit(mimeType: string, range: LineRange | null): number {
  if (mimeType === "text/html") return MAX_INLINE_HTML_SIZE;
  return range ? MAX_TARGET_WINDOW_SIZE : MAX_INLINE_SIZE;
}

/**
 * The whole file unless the link explicitly asks for a compact range view.
 * For targeted links into larger files, a bounded window centered on the
 * target.
 */
async function readInlineText(
  { readSource, size }: ViewedTextFile,
  { viewMode, requestedRange }: FileViewRequest,
  inlineLimit: number,
): Promise<InlineText> {
  const fullContent =
    size <= inlineLimit
      ? ((await readUtf8Bounded(readSource, inlineLimit)) ?? undefined)
      : undefined;
  if (viewMode === "range" && requestedRange) {
    const slice =
      fullContent !== undefined
        ? sliceContentToRange(fullContent, requestedRange)
        : await readExactTextRange(readSource, requestedRange);
    return { slice, fullContent };
  }
  const slice =
    fullContent !== undefined
      ? { content: fullContent, startLine: 1, truncated: false }
      : await readTargetedTextWindow(readSource, requestedRange!);
  return { slice, fullContent };
}

function addInlineText(
  response: FileContentResponse,
  slice: InlineTextSlice,
): void {
  response.content = slice.content;
  response.contentStartLine = slice.startLine;
  if (slice.endLine !== undefined) {
    response.contentEndLine = slice.endLine;
  }
  if (slice.totalLines !== undefined) {
    response.contentTotalLines = slice.totalLines;
  }
  if (slice.truncated) {
    response.contentTruncated = true;
  }
}

/**
 * Add the highlighted source, with paths already known to exist linked, and
 * return the unlinked HTML whose other paths are worth discovering later.
 */
async function addHighlightedSource(
  response: FileContentResponse,
  file: ViewedTextFile,
  content: string,
): Promise<string | undefined> {
  const { projectRoot, relativePath, hostLinkPolicy } = file;
  // Keep source rendering bounded even when the document preview
  // needs all embedded assets. A minified HTML line can be huge.
  const highlightContent = truncateUtf8(content, MAX_HIGHLIGHT_SIZE);
  const result = await highlightFile(highlightContent, relativePath);
  if (!result) return undefined;
  // A path in this file's text is a link when it names a real file
  // here, so an agent handing over a JSON manifest of run outputs
  // becomes navigable without the reader copying paths out.
  const pathIndex = await getProjectPathIndex(projectRoot);
  try {
    response.highlightedHtml = await linkifyProjectPaths(result.html, {
      projectId: file.projectId,
      projectPath: projectRoot,
      index: pathIndex,
      knownAbsoluteFilePaths: hostLinkPolicy?.findKnownAllowedFilePaths,
      pathDiscovery: "known-only",
      selfAbsolutePath: file.filePath,
      selfRelativePath: relativePath,
      resolveAbsoluteFilePaths: hostLinkPolicy?.findAllowedFilePaths,
    });
  } finally {
    pathIndex.release();
  }
  response.highlightedLanguage = result.language;
  response.highlightedTruncated =
    result.truncated || highlightContent.length < content.length;
  return result.html;
}

/**
 * What a Markdown preview renders. A targeted preview keeps the whole
 * document when it fits; an exact range of a larger file is widened to the
 * window around it, so the preview has context.
 */
async function markdownPreviewSource(
  { readSource }: ViewedTextFile,
  { viewMode, requestedRange }: FileViewRequest,
  { slice, fullContent }: InlineText,
): Promise<{ content: string; startLine: number }> {
  if (!requestedRange) return slice;
  if (fullContent !== undefined) return { content: fullContent, startLine: 1 };
  return viewMode === "range"
    ? await readTargetedTextWindow(readSource, requestedRange)
    : slice;
}

/** Render Markdown preview for supported document files. */
async function addMarkdownPreview(
  response: FileContentResponse,
  file: ViewedTextFile,
  view: FileViewRequest,
  text: InlineText,
): Promise<void> {
  const ext = extname(file.relativePath).toLowerCase();
  if (ext !== ".md" && ext !== ".markdown" && ext !== ".qmd") return;
  const { projectRoot, hostLinkPolicy } = file;
  try {
    const source = await markdownPreviewSource(file, view, text);
    const pathIndex = await getProjectPathIndex(projectRoot);
    let renderedMarkdownHtml: string;
    try {
      renderedMarkdownHtml = await renderMarkdownFilePreview(
        source.content,
        {
          localFileBasePath: dirname(file.filePath),
          quartoMarkdown: ext === ".qmd",
          projectFileLinks: {
            projectId: file.projectId,
            projectPath: projectRoot,
            index: pathIndex,
            knownAbsoluteFilePaths: hostLinkPolicy?.findKnownAllowedFilePaths,
            pathDiscovery: "known-only",
            resolveAbsoluteFilePaths: hostLinkPolicy?.findAllowedFilePaths,
          },
        },
        source.startLine,
        view.requestedRange,
        view.viewMode,
      );
    } finally {
      pathIndex.release();
    }
    response.renderedMarkdownHtml = renderedMarkdownHtml;
    response.embeddedMedia = await collectEmbeddedMarkdownMedia(
      renderedMarkdownHtml,
      projectRoot,
      file.strictProjectFileAccess,
    );
  } catch {
    // Ignore markdown rendering errors
  }
}

/**
 * Add a text file's content and requested renderings. Returns highlighted
 * HTML whose remaining paths should be discovered after the response.
 */
async function addTextContent(
  response: FileContentResponse,
  file: ViewedTextFile,
  view: FileViewRequest,
  inlineLimit: number,
): Promise<string | undefined> {
  try {
    const text = await readInlineText(file, view, inlineLimit);
    addInlineText(response, text.slice);
    if (!view.highlight) return undefined;
    const discoveryHtml = await addHighlightedSource(
      response,
      file,
      text.slice.content,
    );
    await addMarkdownPreview(response, file, view, text);
    return discoveryHtml;
  } catch {
    // If we can't read as text, just omit content
    return undefined;
  }
}

/** Add a DuckDB file's tables, or a sample of one. False when the sample fails. */
async function addDuckDbPreview(
  c: Context,
  response: FileContentResponse,
  filePath: string,
): Promise<boolean> {
  const table = c.req.query("duckdbTable");
  if (table === undefined) {
    response.duckdbTables = await readDuckDbCatalog(filePath);
    return true;
  }
  response.duckdbRows = await readDuckDbRows(
    filePath,
    c.req.query("schema") ?? "",
    table,
    c.req.query("column") ?? "",
    c.req.query("text") ?? "",
  );
  return !!response.duckdbRows;
}

/** A refusal to send as is, or what the request may go on to read. */
type Admitted<T> = { refusal: Response } | ({ refusal?: undefined } & T);

/** A regular file's metadata, with the descriptor it was read through if held. */
interface InspectedFile<Handle extends FileHandle | undefined> {
  stats: Stats;
  fileHandle: Handle;
}

interface OpenedFile<Handle extends FileHandle | undefined>
  extends InspectedFile<Handle> {
  filePath: string;
}

export function createFilesRoutes(deps: FilesDeps): Hono {
  const routes = new Hono();

  // Shared file-access policy for absolute/`~` paths (same allow-set as the
  // media doors). Undefined when no allow-list is configured (legacy behavior).
  const pathPolicy =
    deps.allowedPaths !== undefined
      ? createLocalResourcePathPolicy({
          allowedPaths: deps.allowedPaths,
          scanner: deps.scanner,
          includeProjects: deps.includeProjects,
        })
      : undefined;

  /** The checks every read of one project file makes before touching it. */
  const admitFileRequest = async (
    c: Context,
    projectId: string,
  ): Promise<
    Admitted<{
      projectId: UrlProjectId;
      relativePath: string;
      projectRoot: string;
    }>
  > => {
    const relativePath = c.req.query("path");
    if (!isUrlProjectId(projectId)) {
      return { refusal: c.json({ error: "Invalid project ID format" }, 400) };
    }
    if (!relativePath) {
      return { refusal: c.json({ error: "Missing path parameter" }, 400) };
    }
    if (!deps.strictProjectFileAccess && refusesHostPath(c, relativePath)) {
      return { refusal: c.json({ error: "Superuser required" }, 403) };
    }
    // A share names its own folder; it never reaches a worktree beside it.
    const project = deps.strictProjectFileAccess
      ? await deps.scanner.getProject(projectId, { allowStaleSnapshot: true })
      : await findFileProject(deps.scanner, projectId);
    if (!project) {
      return { refusal: c.json({ error: "Project not found" }, 404) };
    }
    return { projectId, relativePath, projectRoot: project.path };
  };

  /**
   * Resolve an admitted path inside its containment boundary, then read its
   * metadata through `inspect`. Strict access instead binds one descriptor.
   */
  const openAdmittedFile = async <Handle extends FileHandle | undefined>(
    c: Context,
    projectRoot: string,
    relativePath: string,
    inspect: (filePath: string) => Promise<InspectedFile<Handle> | null>,
  ): Promise<Admitted<OpenedFile<FileHandle | Handle>>> => {
    if (deps.strictProjectFileAccess) {
      const opened = await openProjectRelativeFile(projectRoot, relativePath);
      const repointed =
        opened &&
        deps.admittedFile &&
        !isSameFile(opened.stats, deps.admittedFile);
      if (repointed) await opened.handle.close();
      if (!opened || repointed) {
        return { refusal: c.json({ error: "File not found" }, 404) };
      }
      return {
        filePath: opened.filePath,
        stats: opened.stats,
        fileHandle: opened.handle,
      };
    }
    const resolved = await resolveFilePath(
      projectRoot,
      relativePath,
      pathPolicy,
    );
    if (resolved === FILE_NOT_FOUND) {
      return { refusal: c.json({ error: "File not found" }, 404) };
    }
    if (typeof resolved !== "string") {
      const error =
        resolved === OUTSIDE_ALLOWED_FOLDERS
          ? OUTSIDE_ALLOWED_FOLDERS_MESSAGE
          : "Invalid file path";
      return { refusal: c.json({ error }, 400) };
    }
    try {
      const inspected = await inspect(resolved);
      return inspected
        ? { filePath: resolved, ...inspected }
        : { refusal: c.json({ error: "Path is not a file" }, 400) };
    } catch {
      return { refusal: c.json({ error: "File not found" }, 404) };
    }
  };

  /**
   * GET /api/projects/:projectId/files
   * Get file metadata and content.
   * Query params:
   *   - path: project-relative path (required); a host path is the superuser's
   *   - highlight: if "true", include syntax-highlighted HTML
   */
  routes.get("/:projectId/files", async (c) => {
    const view: FileViewRequest = {
      highlight: c.req.query("highlight") === "true",
      viewMode: c.req.query("view") === "range" ? "range" : "full",
      requestedRange: getLineRange(
        parsePositiveIntegerQuery(c.req.query("line")),
        parsePositiveIntegerQuery(c.req.query("lineEnd")),
      ),
    };
    const admitted = await admitFileRequest(c, c.req.param("projectId"));
    if (admitted.refusal) return admitted.refusal;
    const { projectId, relativePath, projectRoot } = admitted;
    const opened = await openAdmittedFile(
      c,
      projectRoot,
      relativePath,
      async (path) => {
        const stats = await stat(path);
        return stats.isFile() ? { stats, fileHandle: undefined } : null;
      },
    );
    if (opened.refusal) return opened.refusal;
    const { filePath, stats, fileHandle } = opened;

    const readSource = fileHandle ?? filePath;
    try {
      const mimeType = getMimeType(filePath);
      const isText =
        isTextFile(filePath) ||
        (isSniffableUnknownTextCandidate(filePath, mimeType) &&
          (await isSniffedTextFile(readSource, stats)));

      const response: FileContentResponse = {
        metadata: {
          path: relativePath,
          size: stats.size,
          mimeType,
          isText,
          modifiedAt: Math.round(stats.mtimeMs),
        },
        rawUrl: `/api/projects/${projectId}/files/raw?path=${encodeURIComponent(relativePath)}`,
      };
      // A freshness probe: the same authorization and metadata, no content read.
      if (c.req.query("metadata") === "only") return c.json(response);
      if (
        !deps.strictProjectFileAccess &&
        !isText &&
        c.req.query("duckdbPreview") !== "off" &&
        !(await addDuckDbPreview(c, response, filePath))
      )
        return c.json({ error: "DuckDB sample unavailable" }, 422);

      // Linking a host path tells the reader that file exists.
      const hostLinkPolicy =
        deps.strictProjectFileAccess || isLimitedRequest(c)
          ? undefined
          : pathPolicy;
      const inlineLimit = inlineSizeLimit(mimeType, view.requestedRange);
      const discoveryHtml =
        isText && (stats.size <= inlineLimit || view.requestedRange)
          ? await addTextContent(
              response,
              {
                projectId,
                projectRoot,
                relativePath,
                filePath,
                size: stats.size,
                readSource,
                hostLinkPolicy,
                strictProjectFileAccess: deps.strictProjectFileAccess ?? false,
              },
              view,
              inlineLimit,
            )
          : undefined;

      const result = c.json(response);
      if (discoveryHtml) {
        scheduleFilePathDiscovery({
          html: discoveryHtml,
          projectId,
          projectPath: projectRoot,
          resolveAbsoluteFilePaths: hostLinkPolicy?.findAllowedFilePaths,
          selfAbsolutePath: filePath,
          selfRelativePath: relativePath,
        });
      }
      return result;
    } finally {
      await fileHandle?.close();
    }
  });

  /**
   * GET /api/projects/:projectId/files/raw
   * Get raw file content with appropriate Content-Type.
   * Query params:
   *   - path: project-relative path (required); a host path is the superuser's
   *   - download: if "true", set Content-Disposition to attachment
   */
  routes.get("/:projectId/files/raw", async (c) => {
    const download = c.req.query("download") === "true";
    const admitted = await admitFileRequest(c, c.req.param("projectId"));
    if (admitted.refusal) return admitted.refusal;
    const { relativePath, projectRoot } = admitted;
    const opened = await openAdmittedFile(
      c,
      projectRoot,
      relativePath,
      async (path) => {
        const snapshot = await openMutableFileSnapshot(path, deps.openFile);
        return (
          snapshot && { stats: snapshot.stats, fileHandle: snapshot.handle }
        );
      },
    );
    if (opened.refusal) return opened.refusal;
    const { filePath, stats, fileHandle } = opened;

    const mimeType = getMimeType(filePath);
    const fileName = relativePath.split("/").pop() || "file";
    const cacheMetadata = createMutableFileCacheMetadata(stats);
    const headers = createUntrustedFileResponseHeaders({
      baseHeaders: {
        ...mutableFileCacheHeaders(cacheMetadata),
        "Content-Length": String(stats.size),
      },
      contentType: mimeType,
      disposition: download ? "attachment" : "inline",
      filePath: fileName,
    });

    return createMutableFileResponse(
      c.req.raw.headers,
      { handle: fileHandle, stats },
      cacheMetadata,
      headers,
    );
  });

  /**
   * GET /api/projects/:projectId/files/list?path=<folder>
   * The direct children of one folder, for the File Viewer's path segments.
   * Resolution and containment are the file read's: a relative folder stays
   * inside the project, `""` names its root. Any host path, even one inside
   * the project, is the superuser's alone, as for the Working Tree browser's
   * `root=` listing. A share-scoped instance never lists: a public file grant names
   * files, not folders.
   */
  routes.get("/:projectId/files/list", async (c) => {
    const projectId = c.req.param("projectId");
    const requested = c.req.query("path");
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    if (requested === undefined) {
      return c.json({ error: "Missing path parameter" }, 400);
    }
    if (deps.strictProjectFileAccess) {
      return c.json({ error: "Folder listing is unavailable" }, 404);
    }
    const folderPath = requested === "" ? "." : requested;
    if (refusesHostPath(c, folderPath)) {
      return c.json({ error: "Superuser required" }, 403);
    }
    const project = await findFileProject(deps.scanner, projectId);
    if (!project) {
      return c.json({ error: "Project not found" }, 404);
    }
    const folder = await resolveFilePath(project.path, folderPath, pathPolicy);
    if (folder === FILE_NOT_FOUND) {
      return c.json({ error: "Folder not found" }, 404);
    }
    if (typeof folder !== "string") {
      const error =
        folder === OUTSIDE_ALLOWED_FOLDERS
          ? OUTSIDE_ALLOWED_FOLDERS_MESSAGE
          : "Invalid folder path";
      return c.json({ error }, 400);
    }
    let confinedRoot: string | undefined;
    let dirents: Dirent[];
    try {
      if (isLimitedRequest(c)) confinedRoot = await realpath(project.path);
      dirents = await readdir(folder, { withFileTypes: true });
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === "ENOTDIR"
        ? c.json({ error: "Path is not a folder" }, 400)
        : c.json({ error: "Folder not found" }, 404);
    }
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const entries = await Promise.all(
      dirents
        .slice(0, MAX_FOLDER_LISTING_ENTRIES)
        .map((dirent) =>
          describeFolderEntry(folder, dirent.name, confinedRoot),
        ),
    );
    const response: FolderListingResponse = {
      path: requested,
      entries,
      truncated: dirents.length > MAX_FOLDER_LISTING_ENTRIES,
    };
    return c.json(response);
  });

  /**
   * POST /api/projects/:projectId/diff/expand
   * Compute an expanded diff with full file context.
   *
   * Uses originalFile from the SDK's Edit tool result directly - the SDK never
   * truncates this field (verified up to 150KB+ files).
   *
   * Body:
   *   - filePath: path to file (for syntax highlighting detection)
   *   - oldString: the original text being replaced
   *   - newString: the new text to insert
   *   - originalFile: complete file content from SDK Edit result
   */
  routes.post("/:projectId/diff/expand", async (c) => {
    let body: {
      filePath: string;
      oldString: string;
      newString: string;
      originalFile: string;
    };
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const { filePath, oldString, newString, originalFile } = body;

    if (
      !filePath ||
      typeof oldString !== "string" ||
      typeof newString !== "string" ||
      typeof originalFile !== "string"
    ) {
      return c.json(
        {
          error:
            "Missing required fields: filePath, oldString, newString, originalFile",
        },
        400,
      );
    }

    // Compute the new file content by applying the edit
    const newFullContent = originalFile.replace(oldString, newString);

    // Compute augment with large context (entire file)
    const augment = await computeEditAugment(
      "expand",
      {
        file_path: filePath,
        old_string: originalFile,
        new_string: newFullContent,
      },
      999999, // Full file context
    );

    return c.json({
      structuredPatch: augment.structuredPatch as PatchHunk[],
      diffHtml: augment.diffHtml,
    });
  });

  return routes;
}
