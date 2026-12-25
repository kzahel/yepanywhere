import { statSync } from "node:fs";
import { posix, win32 } from "node:path";
import { buildProjectFileViewerHref } from "@yep-anywhere/shared";
import { isHomeRelativePath } from "../utils/expandHomePath.js";
import { mayStatPaths } from "./host-path-lookups.js";
import { isWindowsDriveAbsolutePath } from "./markdown-destination-path.js";
import { escapeHtml } from "./markdown-html-escaping.js";
import { parseLocalPathReference } from "./markdown-local-links.js";
import type { ProjectFileLinkOptions } from "./project-file-link-options.js";
import type { SafeMarkdownRenderOptions } from "./safe-markdown-options.js";

export interface ProjectFileCodeLink {
  absolutePath: string;
  columnNumber?: number;
  lineNumber?: number;
  relativePath: string;
}

export function getProjectPathFlavor(path: string): "posix" | "windows" {
  return isWindowsDriveAbsolutePath(path) || path.includes("\\")
    ? "windows"
    : "posix";
}

function isProjectAbsolutePath(
  path: string,
  flavor: "posix" | "windows",
): boolean {
  return flavor === "windows" ? win32.isAbsolute(path) : posix.isAbsolute(path);
}

export function resolveProjectPath(
  basePath: string,
  path: string,
  flavor: "posix" | "windows",
): string {
  return flavor === "windows"
    ? win32.resolve(basePath, path)
    : posix.resolve(basePath, path.replaceAll("\\", "/"));
}

export function relativeProjectPath(
  fromPath: string,
  toPath: string,
  flavor: "posix" | "windows",
): string {
  return flavor === "windows"
    ? win32.relative(fromPath, toPath)
    : posix.relative(fromPath, toPath);
}

export function isPathInsideProject(
  absolutePath: string,
  projectRoot: string,
  flavor: "posix" | "windows",
): boolean {
  const relativePath = relativeProjectPath(projectRoot, absolutePath, flavor);
  return (
    relativePath !== "" &&
    !relativePath.startsWith("..") &&
    !isProjectAbsolutePath(relativePath, flavor)
  );
}

export function defaultProjectFileExists(
  absolutePath: string,
  activeRenderOptions: SafeMarkdownRenderOptions,
): boolean {
  if (!mayStatPaths(activeRenderOptions)) return false;
  try {
    return statSync(absolutePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Whether this reference names a file, preferring the watcher-backed trie.
 *
 * The trie answers from cache with no filesystem call, and `undefined` means it
 * proves nothing — which includes every path under a directory whose watch was
 * lost. That degrades to a `statSync`, so an unproven path re-asks rather than
 * going unlinked, except for a reader who may not have paths `stat`ed.
 */
export function projectFileExists(
  options: ProjectFileLinkOptions,
  absolutePath: string,
  relativePath: string,
  activeRenderOptions: SafeMarkdownRenderOptions,
): boolean {
  const known = options.index?.knownFile(relativePath);
  if (known !== undefined) return known;
  if (options.pathDiscovery === "known-only") return false;
  options.onUnversionedLookup?.();
  activeRenderOptions.onUnprovenFile?.(relativePath);
  return options.fileExists
    ? options.fileExists(absolutePath, relativePath)
    : defaultProjectFileExists(absolutePath, activeRenderOptions);
}

export function resolveProjectFileCodeReference(
  text: string,
  options: ProjectFileLinkOptions,
  activeRenderOptions: SafeMarkdownRenderOptions,
  projectFileCodeLinkCache: Map<string, ProjectFileCodeLink | null>,
): ProjectFileCodeLink | null {
  const trimmed = text.trim();
  if (
    !trimmed ||
    trimmed.includes("\n") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("//")
  ) {
    return null;
  }

  const parsed = parseLocalPathReference(trimmed);
  const filePath = parsed.filePath;
  if (
    !filePath ||
    filePath === "." ||
    isHomeRelativePath(filePath) ||
    filePath.endsWith("/") ||
    filePath.endsWith("\\") ||
    (/^[a-z][a-z0-9+.-]*:/i.test(filePath) &&
      !isWindowsDriveAbsolutePath(filePath))
  ) {
    return null;
  }

  const cacheKey = `${options.projectId}\0${options.projectPath}\0${trimmed}`;
  // This module-level map never invalidates, so it memoizes only the `statSync`
  // oracle: over the trie an answer would outlive the fact behind it, and a
  // confined reader must not be handed that oracle's answers.
  const memoize = !options.index && mayStatPaths(activeRenderOptions);
  if (memoize && projectFileCodeLinkCache.has(cacheKey)) {
    return projectFileCodeLinkCache.get(cacheKey) ?? null;
  }

  const flavor = getProjectPathFlavor(options.projectPath);
  const projectRoot = resolveProjectPath(options.projectPath, "", flavor);
  const absolutePath = isProjectAbsolutePath(filePath, flavor)
    ? resolveProjectPath(filePath, "", flavor)
    : resolveProjectPath(projectRoot, filePath, flavor);

  if (!isPathInsideProject(absolutePath, projectRoot, flavor)) {
    if (memoize) projectFileCodeLinkCache.set(cacheKey, null);
    return null;
  }

  const relativePath = relativeProjectPath(
    projectRoot,
    absolutePath,
    flavor,
  ).replaceAll("\\", "/");
  if (!relativePath || relativePath.startsWith("..")) {
    if (memoize) projectFileCodeLinkCache.set(cacheKey, null);
    return null;
  }

  const exists = projectFileExists(
    options,
    absolutePath,
    relativePath,
    activeRenderOptions,
  );
  if (!exists) {
    if (memoize) projectFileCodeLinkCache.set(cacheKey, null);
    return null;
  }

  const target: ProjectFileCodeLink = {
    absolutePath,
    relativePath: isHomeRelativePath(relativePath)
      ? `./${relativePath}`
      : relativePath,
    lineNumber: parsed.lineNumber,
    columnNumber: parsed.columnNumber,
  };
  if (memoize) projectFileCodeLinkCache.set(cacheKey, target);
  return target;
}

export function renderProjectFileLinkOpen(
  options: ProjectFileLinkOptions,
  target: ProjectFileCodeLink,
  linkOptions: {
    className?: string;
    privateReference?: boolean;
    title?: string;
  } = {},
): string {
  const attributes: Array<[string, string]> = [
    [
      "href",
      buildProjectFileViewerHref({
        projectId: options.projectId,
        filePath: target.relativePath,
        lineNumber: target.lineNumber,
        columnNumber: target.columnNumber,
      }),
    ],
    ["data-ya-resource", "project-file"],
    ["data-ya-project-id", options.projectId],
    ["data-ya-path", target.relativePath],
    [
      "title",
      linkOptions.title ??
        `${target.relativePath}${target.lineNumber !== undefined ? `:${target.lineNumber}` : ""}\nClick to view, or use a browser link gesture to open this file`,
    ],
  ];
  if (linkOptions.className) {
    attributes.unshift(["class", linkOptions.className]);
  }
  if (linkOptions.privateReference) {
    attributes.push(["data-ya-private-project-file-link", "true"]);
  }
  if (target.lineNumber !== undefined) {
    attributes.push(["data-ya-line", String(target.lineNumber)]);
  }
  if (target.columnNumber !== undefined) {
    attributes.push(["data-ya-column", String(target.columnNumber)]);
  }

  const attrs = attributes
    .map(([name, value]) => `${name}="${escapeHtml(value)}"`)
    .join(" ");
  return `<a ${attrs}>`;
}

/** Render one already-authorized path through the project FileViewer route. */
export function renderProjectFileViewerLink(
  projectId: string,
  target: { filePath: string; lineNumber?: number; columnNumber?: number },
  label: string,
): string {
  const { filePath, lineNumber, columnNumber } = target;
  const open = renderProjectFileLinkOpen(
    { projectId, projectPath: "" },
    {
      absolutePath: filePath,
      relativePath: filePath,
      lineNumber,
      columnNumber,
    },
    { privateReference: true },
  );
  return `${open}${escapeHtml(label)}</a>`;
}

export function renderProjectFileCodeLink(
  text: string,
  activeRenderOptions: SafeMarkdownRenderOptions,
  projectFileCodeLinkCache: Map<string, ProjectFileCodeLink | null>,
): string | null {
  const options = activeRenderOptions.projectFileLinks;
  if (!options) {
    return null;
  }

  const target = resolveProjectFileCodeReference(
    text,
    options,
    activeRenderOptions,
    projectFileCodeLinkCache,
  );
  if (!target) {
    return null;
  }
  const open = renderProjectFileLinkOpen(options, target, {
    className: "fixed-font-file-link",
    privateReference: !options.publicShare,
  });
  return `${open}<code>${escapeHtml(text)}</code></a>`;
}
