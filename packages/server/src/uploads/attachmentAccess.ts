import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { listedProjectId } from "../metadata/session-working-project.js";
import { encodeProjectId } from "../projects/paths.js";
import { isSameProjectId } from "../projects/projectEquivalence.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import {
  type SessionLaunchFolderSource,
  sessionLaunchPlace,
} from "../supervisor/session-launch-folder.js";
import {
  getLegacyProjectAttachmentDir,
  isSafeUploadPathSegment,
  resolveUploadStoragePath,
} from "./manager.js";

export interface AttachmentDirectory {
  directory: string;
  /** Trusted ancestor. Nothing below it may be a symlink. */
  anchor: string;
}

/**
 * The folders a session's uploads are stored for: its project's, and the one it
 * runs in when that is another, such as a worktree. Files queued for the
 * session are stored for the latter.
 */
export function sessionAttachmentFolders(
  saved: SessionLaunchFolderSource | undefined,
  sessionId: string,
  projectId: UrlProjectId,
  projectPath: string,
): string[] {
  const launch = sessionLaunchPlace(saved, sessionId, projectPath);
  return isSameProjectId(
    listedProjectId(saved, launch.projectId),
    listedProjectId(saved, projectId),
  ) && launch.folder !== projectPath
    ? [projectPath, launch.folder]
    : [projectPath];
}

/** Every directory that can hold a session's uploads, newest layout first. */
export function sessionAttachmentDirectories(
  storagePolicy: ProjectStoragePolicy,
  projectPath: string,
  projectId: string,
  sessionId: string,
): AttachmentDirectory[] {
  if (!isSafeUploadPathSegment(sessionId)) return [];
  const { dataDir } = storagePolicy;
  const appDataRoot = storagePolicy.appDataRoot(projectPath);
  // Older uploads are filed by the project a session was then listed under.
  const legacyUploads = [
    ...new Set<string>([projectId, encodeProjectId(projectPath)]),
  ].flatMap(
    (id) =>
      resolveUploadStoragePath(join(dataDir, "uploads"), id, sessionId) ?? [],
  );
  return [
    ...storagePolicy
      .readPaths(projectPath, "attachments", sessionId)
      .map((directory) => ({
        directory,
        anchor: directory.startsWith(appDataRoot) ? dataDir : projectPath,
      })),
    {
      directory: getLegacyProjectAttachmentDir(projectPath, sessionId),
      anchor: projectPath,
    },
    ...legacyUploads.map((directory) => ({ directory, anchor: dataDir })),
  ];
}

/**
 * The physical path of an attachment, or undefined when it does not exist or
 * is reached through a symlink below the anchor.
 */
export async function resolveAttachmentFile(
  { directory, anchor }: AttachmentDirectory,
  filename: string,
): Promise<string | undefined> {
  const path = join(directory, filename);
  const [physicalPath, physicalAnchor] = await Promise.all([
    realpath(path).catch(() => undefined),
    realpath(anchor).catch(() => undefined),
  ]);
  if (
    physicalPath &&
    physicalAnchor &&
    physicalPath === join(physicalAnchor, relative(anchor, path))
  )
    return physicalPath;
  return undefined;
}

/** Expand a leading `~` the same way the project file APIs do. */
function expandUserHomePath(filePath: string): string {
  if (filePath === "~") {
    return homedir();
  }
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return resolve(homedir(), filePath.slice(2));
  }
  return filePath;
}

function isInsideDirectory(filePath: string, directory: string): boolean {
  const relativePath = relative(resolve(directory), resolve(filePath));
  return (
    relativePath !== "" &&
    !relativePath.startsWith("..") &&
    !isAbsolute(relativePath)
  );
}

/**
 * Canonical absolute path of a YA-managed attachment, or null when the path
 * is not under the app-data attachments or legacy uploads tree.
 */
export function canonicalizeManagedAttachmentPath(
  filePath: string,
  dataDir: string,
): string | null {
  const trimmed = filePath.trim();
  if (!trimmed) {
    return null;
  }
  const expanded = expandUserHomePath(trimmed);
  if (!isAbsolute(expanded) && !/^[A-Za-z]:[\\/]/.test(expanded)) {
    return null;
  }

  const resolved = resolve(expanded);
  const projectsRoot = resolve(dataDir, "projects");
  if (isInsideDirectory(resolved, projectsRoot)) {
    const parts = relative(projectsRoot, resolved).split(sep);
    if (parts.length >= 4 && parts[1] === "attachments") {
      return resolved;
    }
    return null;
  }

  const uploadsRoot = resolve(dataDir, "uploads");
  if (isInsideDirectory(resolved, uploadsRoot)) {
    const parts = relative(uploadsRoot, resolved).split(sep);
    if (parts.length >= 3) {
      return resolved;
    }
  }
  return null;
}
