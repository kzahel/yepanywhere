import { lstat, realpath } from "node:fs/promises";
import { dirname, isAbsolute, normalize, relative, resolve } from "node:path";
import type { Context } from "hono";
import { isLimitedRequest } from "../auth/principal.js";
import { expandHomePath } from "../utils/expandHomePath.js";
import type { createLocalResourcePathPolicy } from "./local-resource-policy.js";

export type LocalResourcePathPolicy = ReturnType<
  typeof createLocalResourcePathPolicy
>;
export const OUTSIDE_ALLOWED_FOLDERS = Symbol("outside allowed folders");
export const FILE_NOT_FOUND = Symbol("file not found");

/** Whether a normalized, home-expanded path names the host, not the project. */
function isNormalizedHostPath(normalized: string): boolean {
  return isAbsolute(normalized) || /^[a-zA-Z]:/.test(normalized);
}

/** Host paths are the superuser's alone, whatever the file-access policy. */
export function refusesHostPath(c: Context, requestedPath: string): boolean {
  return (
    isLimitedRequest(c) &&
    isNormalizedHostPath(normalize(expandHomePath(requestedPath)))
  );
}

/**
 * Validate and resolve a file path for authenticated project file APIs.
 *
 * Relative paths stay project-contained and symlink-safe. Absolute and
 * home-relative paths are intentionally allowed here because the authenticated
 * YA operator can already inspect host files through provider actions. A
 * limited user's project grant is no such authority: routes must refuse their
 * host paths (`refusesHostPath`) before calling this. Public share file routes
 * use separate share-scoped resolution.
 */
export async function resolveFilePath(
  projectRoot: string,
  relativePath: string,
  pathPolicy?: LocalResourcePathPolicy,
): Promise<
  string | null | typeof OUTSIDE_ALLOWED_FOLDERS | typeof FILE_NOT_FOUND
> {
  // Normalize the path to handle . and ..
  const normalized = normalize(expandHomePath(relativePath));

  if (isNormalizedHostPath(normalized)) {
    const resolved =
      (await realpath(normalized).catch(() => null)) ?? normalized;
    // When a file-access policy is configured, absolute/`~` paths must fall
    // inside an allowed prefix (projects ∪ uploads ∪ temp ∪ home ∪ custom).
    // Without a policy (tests/embedding) the legacy any-readable-path behavior
    // is preserved.
    if (pathPolicy) {
      const allowed = await pathPolicy.getAllowedPaths();
      const ok = allowed.some((prefix) =>
        isPathInsideDirectory(resolved, prefix),
      );
      if (!ok) {
        return OUTSIDE_ALLOWED_FOLDERS;
      }
    }
    return resolved;
  }

  // Reject paths that try to escape (after normalization, should not start with ..)
  if (normalized.startsWith("..")) {
    return null;
  }

  // Resolve to absolute path
  const resolved = resolve(projectRoot, normalized);

  // Verify the resolved path is still within project root
  const normalizedRoot = resolve(projectRoot);
  if (!isPathInsideDirectory(resolved, normalizedRoot)) {
    return null;
  }

  const realRoot = await realpath(normalizedRoot).catch(() => null);
  if (!realRoot) {
    return null;
  }

  // The lexical check above blocks ordinary traversal. This second check is
  // the security boundary for symlinks inside a project; keeping it here keeps
  // the file API simple while allowing normal in-project symlinks. A missing
  // path is judged by its nearest existing ancestor, and a link that resolves
  // to nothing is refused like one that escapes, so that no answer tells
  // whether a file outside the project exists.
  for (let path = resolved; ; path = dirname(path)) {
    const real = await realpath(path).catch(() => null);
    if (real) {
      if (!isPathInsideDirectory(real, realRoot)) return null;
      return path === resolved ? real : FILE_NOT_FOUND;
    }
    if (path === normalizedRoot) return FILE_NOT_FOUND;
    if (await lstat(path).catch(() => null)) return null;
  }
}

export function isPathInsideDirectory(
  filePath: string,
  directory: string,
): boolean {
  const relativePath = relative(resolve(directory), resolve(filePath));
  return (
    relativePath === "" ||
    (relativePath !== "" &&
      !relativePath.startsWith("..") &&
      !isAbsolute(relativePath))
  );
}
