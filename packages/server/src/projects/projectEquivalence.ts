import type { UrlProjectId } from "@yep-anywhere/shared";
import { decodeProjectId, getProjectIdentityKey } from "./paths.js";

/** A drive or UNC path. A leading `//` is an ordinary path on POSIX. */
const WINDOWS_PATH = /^(?:[a-z]:[\\/]|\\\\)/i;

/**
 * Whether two project ids name one project. Only the id itself counts, plus
 * other spellings of the same Windows path. A POSIX path has one spelling: a
 * backslash there is part of a name, and a symbolic link to a project is
 * another project, because whoever can write the link can retarget it.
 */
export function isSameProjectId(
  left: string,
  right: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (left === right) return true;
  const paths = [left, right].map((id) => decodeProjectId(id as UrlProjectId));
  if (platform !== "win32" && !paths.every((path) => WINDOWS_PATH.test(path)))
    return false;
  const [a, b] = paths.map(getProjectIdentityKey);
  return a === b;
}
