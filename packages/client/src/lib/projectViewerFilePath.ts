import { fromUrlProjectId, isUrlProjectId } from "@yep-anywhere/shared";
import {
  getProjectRelativePath,
  isAbsoluteLikePath,
  isHomeRelativePath,
  normalizeRelativeSeparators,
  stripTrailingPathSeparators,
} from "./text";

export function getProjectPath(projectId: string): string | null {
  if (!isUrlProjectId(projectId)) {
    return null;
  }
  try {
    const projectPath = fromUrlProjectId(projectId);
    return stripTrailingPathSeparators(projectPath);
  } catch {
    return null;
  }
}

/**
 * The path a project file request should name: project-relative for a file in
 * the project, however it was written, since the server serves a limited user
 * no absolute path. It names a file already resolved, so a backslash in a POSIX
 * name stays the character it is.
 */
export function toProjectRelativeViewerPath(
  projectId: string,
  filePath: string,
): string {
  if (isHomeRelativePath(filePath)) return filePath;
  const projectPath = getProjectPath(projectId);
  const posixRoot =
    projectPath?.startsWith("/") && !projectPath.startsWith("//")
      ? `${projectPath}/`
      : null;
  if (posixRoot && filePath.startsWith(posixRoot)) {
    const relativePath = filePath.slice(posixRoot.length);
    if (relativePath && !/^[~/]/.test(relativePath)) return relativePath;
  }
  return getProjectRelativePath(filePath, projectPath) ?? filePath;
}

/**
 * `toProjectRelativeViewerPath` for a path as an agent or tool wrote it, where
 * a relative path in a Windows project may have backslashes for separators.
 */
export function getProjectViewerFilePath(
  projectId: string,
  filePath: string,
): string {
  if (isHomeRelativePath(filePath)) return filePath;
  const projectPath = getProjectPath(projectId);
  const projectRelativePath = getProjectRelativePath(filePath, projectPath);
  if (projectRelativePath !== null) return projectRelativePath;
  return isAbsoluteLikePath(filePath)
    ? filePath
    : normalizeRelativeSeparators(filePath, projectPath);
}
