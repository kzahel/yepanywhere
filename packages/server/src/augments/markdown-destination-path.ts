import { parseLineColumn } from "@yep-anywhere/shared";

function decodeHostlessFileUrl(href: string): string | null {
  if (!/^file:\/\/\/(?!\/)/i.test(href)) return null;
  const pathname = href.slice("file://".length).split(/[?#]/, 1)[0] ?? "";
  if (/%2f/i.test(pathname)) return null;

  try {
    const path = decodeURIComponent(pathname);
    if (/^\/[a-z][:|](?:\/|$)/i.test(path) || /[\\?#\p{Cc}]/u.test(path)) {
      return null;
    }
    // A file URL names the literal file. The viewer trims paths and reads :N
    // as a line number, so these spellings cannot open the exact target.
    return path.trimEnd() === path && parseLineColumn(path).path === path
      ? path
      : null;
  } catch {
    return null;
  }
}

export function decodeMarkdownDestinationPath(
  href: string,
  fileUrls = false,
): string | null {
  const destination = href.trim();
  if (/^file:/i.test(destination)) {
    return fileUrls ? decodeHostlessFileUrl(destination) : null;
  }

  try {
    return decodeURIComponent(destination);
  } catch {
    return destination;
  }
}

export function isWindowsDriveAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path);
}
