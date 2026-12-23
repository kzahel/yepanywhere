const WINDOWS_DRIVE_ROOT_RE = /^[a-zA-Z]:\/$/;
const WINDOWS_DRIVE_PREFIX_RE = /^([a-zA-Z]):/;

export function normalizePathSeparators(path: string): string {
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

  const lastSlash = Math.max(
    trimmed.lastIndexOf("/"),
    trimmed.lastIndexOf("\\"),
  );
  return lastSlash >= 0 ? trimmed.slice(lastSlash + 1) || trimmed : trimmed;
}
