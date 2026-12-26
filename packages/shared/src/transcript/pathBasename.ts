const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\/$/;
const WINDOWS_DRIVE_PREFIX_RE = /^([a-zA-Z]):/;

/**
 * Whether a path is absolute on a POSIX host, where a backslash is a character
 * of a file's name. `//host/share` and a browser's `/C:/` are Windows paths.
 */
export function isPosixAbsolutePath(path: string): boolean {
  return /^\/(?![\\/]|[a-zA-Z]:(?:[\\/]|$))/.test(path);
}

/** A path with `/` between its folders, however Windows spelled it. */
export function normalizePathSeparators(path: string): string {
  if (isPosixAbsolutePath(path)) return path;
  return path.replace(/\\/g, "/").replace(/^\/([a-zA-Z]:\/)/, "$1");
}

export function stripTrailingPathSeparators(path: string): string {
  const normalized = normalizePathSeparators(path).replace(
    WINDOWS_DRIVE_PREFIX_RE,
    (_match, drive) => `${drive.toUpperCase()}:`,
  );
  if (normalized === "/" || WINDOWS_DRIVE_ROOT_RE.test(normalized))
    return normalized;
  let end = normalized.length;
  while (end > 0 && normalized[end - 1] === "/") end -= 1;
  return normalized.slice(0, end);
}

export function getPathBasename(filePath: string): string {
  const trimmed = stripTrailingPathSeparators(filePath);
  if (!trimmed) {
    return filePath;
  }
  if (WINDOWS_DRIVE_ROOT_RE.test(trimmed) || trimmed === "/") {
    return trimmed;
  }

  const lastSlash = trimmed.lastIndexOf("/");
  return lastSlash >= 0 ? trimmed.slice(lastSlash + 1) || trimmed : trimmed;
}
