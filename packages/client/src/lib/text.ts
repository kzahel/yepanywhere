import {
  getPathBasename,
  isPosixAbsolutePath,
  normalizePathSeparators,
  stripTrailingPathSeparators,
} from "@yep-anywhere/shared/transcript/pathBasename";

export {
  getPathBasename,
  normalizePathSeparators,
  stripTrailingPathSeparators,
};

export function truncateText(text: string, maxLength = 60): string {
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

const WINDOWS_DRIVE_PATH_RE = /^[a-zA-Z]:\//;

/**
 * A relative path's folders separated by `/`. Under a POSIX project its
 * backslashes are characters of the names; without a known project they are
 * taken for Windows separators.
 */
export function normalizeRelativeSeparators(
  path: string,
  projectPath: string | null | undefined,
): string {
  return projectPath && isPosixAbsolutePath(projectPath)
    ? path
    : normalizePathSeparators(path);
}

/** The same without a leading `./`, which only a literal `~` folder needs. */
export function normalizeRelativePath(
  path: string,
  projectPath: string | null | undefined,
): string {
  return normalizeRelativeSeparators(path, projectPath).replace(/^\.\/+/, "");
}

function isWindowsComparablePath(path: string): boolean {
  return WINDOWS_DRIVE_PATH_RE.test(path) || path.startsWith("//");
}

function normalizeForPathComparison(path: string): string {
  return stripTrailingPathSeparators(path.trim());
}

function comparisonKey(path: string): string {
  return isWindowsComparablePath(path) ? path.toLowerCase() : path;
}

export function isAbsoluteLikePath(path: string): boolean {
  const normalized = normalizePathSeparators(path);
  return (
    normalized.startsWith("/") ||
    normalized.startsWith("//") ||
    WINDOWS_DRIVE_PATH_RE.test(normalized)
  );
}

export function getAbsoluteFilePath(
  filePath: string,
  projectPath: string | null | undefined,
): string | null {
  if (isAbsoluteLikePath(filePath)) {
    return filePath;
  }
  if (!projectPath || isHomeRelativePath(filePath)) {
    return null;
  }
  return `${stripTrailingPathSeparators(projectPath)}/${normalizeRelativePath(
    filePath,
    projectPath,
  )}`;
}

export function isHomeRelativePath(path: string): boolean {
  return path === "~" || /^~[\\/]/.test(path);
}

export function getProjectRelativeFilePath(
  filePath: string,
  projectPath: string | null | undefined,
): string | null {
  if (isHomeRelativePath(filePath)) return null;
  if (isAbsoluteLikePath(filePath)) {
    return getProjectRelativePath(filePath, projectPath);
  }
  const relativePath = normalizeRelativePath(filePath, projectPath);
  return isHomeRelativePath(relativePath) ? `./${relativePath}` : relativePath;
}

/**
 * Return a project-relative path if filePath is inside projectPath.
 *
 * The returned path uses forward slashes for display and project file-viewer
 * URLs, while callers keep the raw path separately when they need it.
 */
export function getProjectRelativePath(
  filePath: string,
  projectPath: string | null | undefined,
): string | null {
  if (!projectPath) {
    return null;
  }

  const file = normalizeForPathComparison(filePath);
  const project = normalizeForPathComparison(projectPath);
  if (!file || !project) {
    return null;
  }

  const fileKey = comparisonKey(file);
  const projectKey = comparisonKey(project);
  if (fileKey === projectKey) {
    return ".";
  }

  const prefix = `${project}/`;
  const prefixKey = `${projectKey}/`;
  if (!fileKey.startsWith(prefixKey)) {
    return null;
  }

  const relativePath = file.slice(prefix.length);
  return isHomeRelativePath(relativePath) ? `./${relativePath}` : relativePath;
}

export function splitDisplayPath(displayPath: string): {
  dir: string;
  name: string;
} {
  const lastSlash = Math.max(
    displayPath.lastIndexOf("/"),
    displayPath.lastIndexOf("\\"),
  );
  return lastSlash >= 0
    ? {
        dir: displayPath.slice(0, lastSlash + 1),
        name: displayPath.slice(lastSlash + 1),
      }
    : { dir: "", name: displayPath };
}

/**
 * Shorten path by replacing home directory with ~
 */
export function shortenPath(path: string): string {
  const normalized = normalizePathSeparators(path);
  const homePatterns = [
    /^\/home\/[^/]+/, // Linux: /home/username
    /^\/Users\/[^/]+/, // macOS: /Users/username
    /^[a-zA-Z]:\/Users\/[^/]+/, // Windows: C:/Users/username
  ];

  for (const pattern of homePatterns) {
    if (pattern.test(normalized)) {
      return normalized.replace(pattern, "~");
    }
  }

  return isAbsoluteLikePath(path) ? path : normalizeRelativePath(path, null);
}

/**
 * Return the most readable form of filePath:
 * - project-relative if the file is under projectPath (e.g. "src/foo.ts")
 * - ~/… relative if the file is under the home directory
 * - absolute path otherwise
 */
export function makeDisplayPath(
  filePath: string,
  projectPath: string | null | undefined,
): string {
  const projectRelativePath = getProjectRelativePath(filePath, projectPath);
  if (projectRelativePath !== null) return projectRelativePath;
  if (!isAbsoluteLikePath(filePath) && !isHomeRelativePath(filePath))
    return normalizeRelativePath(filePath, projectPath);
  return shortenPath(filePath);
}
