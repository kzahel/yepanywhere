import { fromUrlProjectId, isUrlProjectId } from "@yep-anywhere/shared";
import {
  getProjectRelativePath,
  isHomeRelativePath,
  normalizePathSeparators,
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
 * no absolute path.
 */
export function getProjectViewerFilePath(
  projectId: string,
  filePath: string,
): string {
  if (isHomeRelativePath(filePath)) return filePath;
  const projectPath = getProjectPath(projectId);
  const projectRelativePath = getProjectRelativePath(filePath, projectPath);
  if (projectRelativePath !== null) {
    return projectRelativePath;
  }

  const normalizedPath = normalizePathSeparators(filePath);
  const isAbsolutePath =
    normalizedPath.startsWith("/") || /^[a-zA-Z]:\//.test(normalizedPath);
  return !isAbsolutePath && filePath.includes("\\")
    ? normalizePathSeparators(filePath)
    : filePath;
}
