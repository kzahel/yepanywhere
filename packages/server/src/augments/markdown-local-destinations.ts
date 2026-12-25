import { isAbsolute, normalize, posix, win32 } from "node:path";
import { expandHomePath, isHomeRelativePath } from "../utils/expandHomePath.js";
import {
  decodeMarkdownDestinationPath,
  isWindowsDriveAbsolutePath,
} from "./markdown-destination-path.js";
import {
  getExtension,
  getFileName,
  isLocalFilePath,
  type LocalPathReference,
  parseLocalPathReference,
} from "./markdown-local-links.js";
import {
  EXTENSIONLESS_IMAGE_CANDIDATES,
  MEDIA_EXTENSIONS,
} from "./markdown-media-types.js";
import {
  defaultProjectFileExists,
  getProjectPathFlavor,
  isPathInsideProject,
  projectFileExists,
  relativeProjectPath,
  resolveProjectPath,
} from "./markdown-project-file-links.js";
import type { SafeMarkdownRenderOptions } from "./safe-markdown-options.js";

function resolveLocalRelativePath(
  basePath: string,
  relativePath: string,
): string {
  if (isWindowsDriveAbsolutePath(basePath) || basePath.includes("\\")) {
    return win32.resolve(basePath, relativePath);
  }
  return posix.resolve(basePath, relativePath.replaceAll("\\", "/"));
}

function localMarkdownImageExists(
  absolutePath: string,
  activeRenderOptions: SafeMarkdownRenderOptions,
): boolean {
  const projectOptions = activeRenderOptions.projectFileLinks;
  if (!projectOptions) {
    return defaultProjectFileExists(absolutePath, activeRenderOptions);
  }

  const flavor = getProjectPathFlavor(projectOptions.projectPath);
  const projectRoot = resolveProjectPath(
    projectOptions.projectPath,
    "",
    flavor,
  );
  const normalizedPath = resolveProjectPath(absolutePath, "", flavor);
  if (!isPathInsideProject(normalizedPath, projectRoot, flavor)) {
    projectOptions.onUnversionedLookup?.();
    return defaultProjectFileExists(normalizedPath, activeRenderOptions);
  }

  const relativePath = relativeProjectPath(
    projectRoot,
    normalizedPath,
    flavor,
  ).replaceAll("\\", "/");
  return projectFileExists(
    projectOptions,
    normalizedPath,
    relativePath,
    activeRenderOptions,
  );
}

export function resolveLocalMarkdownImage(
  reference: LocalPathReference,
  activeRenderOptions: SafeMarkdownRenderOptions,
): { ext: string; reference: LocalPathReference } | null {
  const exactExtension = getExtension(reference.filePath);
  if (MEDIA_EXTENSIONS.has(exactExtension)) {
    return { ext: exactExtension, reference };
  }

  const fileName = getFileName(reference.filePath);
  if (fileName.includes(".")) {
    return null;
  }

  for (const ext of EXTENSIONLESS_IMAGE_CANDIDATES) {
    const candidate = {
      ...reference,
      filePath: `${reference.filePath}.${ext}`,
    };
    if (localMarkdownImageExists(candidate.filePath, activeRenderOptions)) {
      return { ext, reference: candidate };
    }
  }
  return null;
}

/**
 * `href` as written when rendering with `siteRelativeReferences` and it names
 * a path or fragment on the serving site; null otherwise.
 */
export function siteRelativeReference(
  href: string,
  activeRenderOptions: SafeMarkdownRenderOptions,
): string | null {
  if (!activeRenderOptions.siteRelativeReferences) return null;
  const trimmed = href.trim();
  if (
    !trimmed ||
    /[\p{C}\s]/u.test(trimmed) ||
    trimmed.startsWith("//") ||
    /^[a-z][a-z0-9+.-]*:/i.test(trimmed)
  )
    return null;
  return trimmed;
}

/** Links reach an endpoint for authorization. Includes stay in their base. */
export function resolveLocalMarkdownHref(
  href: string,
  activeRenderOptions: SafeMarkdownRenderOptions,
  options: { parentSegments?: boolean; fileUrls?: boolean } = {},
): LocalPathReference | null {
  const decoded = decodeMarkdownDestinationPath(href, options.fileUrls);
  if (!decoded) return null;

  const parsed = parseLocalPathReference(decoded);
  const { filePath } = parsed;
  if (filePath === "~") return null;
  const { projectFileLinks } = activeRenderOptions;
  const basePath =
    activeRenderOptions.localFileBasePath ??
    (options.parentSegments
      ? activeRenderOptions.messageFileBasePath
      : undefined);
  if (isHomeRelativePath(filePath)) {
    if (
      !options.parentSegments ||
      projectFileLinks?.publicShare ||
      !(
        activeRenderOptions.localHomePaths ||
        projectFileLinks?.resolveAbsoluteFilePaths
      ) ||
      /[\\/]$/.test(filePath)
    )
      return null;
    const expanded = expandHomePath(filePath);
    return isLocalFilePath(expanded) ? { ...parsed, filePath: expanded } : null;
  }
  if (isLocalFilePath(decoded)) return parsed;
  if (
    !basePath ||
    isAbsolute(decoded) ||
    decoded.startsWith("#") ||
    /^[a-z][a-z0-9+.-]*:/i.test(decoded)
  ) {
    return null;
  }

  const normalized = normalize(filePath);
  if (
    !normalized ||
    normalized === "." ||
    (!options.parentSegments && normalized.split(/[\\/]+/).includes(".."))
  ) {
    return null;
  }
  const resolved = resolveLocalRelativePath(basePath, normalized);
  return { ...parsed, filePath: resolved };
}
