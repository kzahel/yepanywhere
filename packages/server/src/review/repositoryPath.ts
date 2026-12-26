import * as fs from "node:fs/promises";
import * as path from "node:path";
import { MAX_REVIEW_PATH_LENGTH } from "@yep-anywhere/shared";
import { HttpError } from "../middleware/error-handler.js";

/**
 * Validate the repository-relative path accepted by git APIs. A backslash is a
 * separator on Windows, where it could hide `..`, and a character of the name
 * elsewhere. A drive letter is refused everywhere.
 */
export function repositoryRelativePath(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (
    value.length === 0 ||
    value.length > MAX_REVIEW_PATH_LENGTH ||
    value.includes("\0") ||
    (platform === "win32" && value.includes("\\")) ||
    path.posix.isAbsolute(value) ||
    /^[a-z]:[\\/]/i.test(value)
  ) {
    throw new HttpError(400, "Review paths must be repository-relative");
  }
  const segments = value.split("/");
  if (
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    )
  ) {
    throw new HttpError(400, "Review paths must not traverse the repository");
  }
  return value;
}

/** Resolve a worktree path and reject symlinks that escape the project root. */
export async function repositoryFilePath(
  projectPath: string,
  relativePath: string,
): Promise<string> {
  const candidate = await repositoryFilePathIfExists(projectPath, relativePath);
  if (!candidate) {
    throw new HttpError(400, `Review source does not exist: ${relativePath}`);
  }
  return candidate;
}

/** The same boundary for relocation, where an ordinary missing file is gone. */
export async function repositoryFilePathIfExists(
  projectPath: string,
  relativePath: string,
): Promise<string | null> {
  const candidate = await repositoryPathIfExists(projectPath, relativePath);
  if (candidate && !(await fs.stat(candidate)).isFile()) {
    throw new HttpError(400, `Review source is not a file: ${relativePath}`);
  }
  return candidate;
}

/** The same boundary for any entry, such as a submodule's directory. */
export async function repositoryPathIfExists(
  projectPath: string,
  relativePath: string,
): Promise<string | null> {
  return (await resolveRepositoryPath(projectPath, relativePath))?.path ?? null;
}

/** The same with the resolved root it was judged against, for opening it. */
export async function resolveRepositoryPath(
  projectPath: string,
  relativePath: string,
): Promise<{ root: string; path: string } | null> {
  const safePath = repositoryRelativePath(relativePath);
  const root = await fs.realpath(projectPath);
  let candidate: string;
  try {
    candidate = await fs.realpath(path.resolve(root, safePath));
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // ENOTDIR: a parent directory was replaced by a file.
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
  const fromRoot = path.relative(root, candidate);
  if (
    fromRoot.startsWith(`..${path.sep}`) ||
    fromRoot === ".." ||
    path.isAbsolute(fromRoot)
  ) {
    throw new HttpError(400, "Review source escapes the project root");
  }
  return { root, path: candidate };
}
