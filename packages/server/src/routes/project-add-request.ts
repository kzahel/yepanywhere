import { homedir } from "node:os";
import {
  normalizeProjectCodeName,
  normalizeProjectName,
} from "@yep-anywhere/shared";
import { canonicalizeProjectPath } from "../projects/paths.js";

/**
 * A typed project path as the server will store it: `~` expanded, no trailing
 * separator. A backslash is one only in a Windows path; elsewhere a folder's
 * name may end in it.
 */
export function normalizeAddedProjectPath(
  typed: string,
  platform: NodeJS.Platform = process.platform,
): string {
  let normalizedPath = typed.trim();
  if (normalizedPath.startsWith("~")) {
    normalizedPath = normalizedPath.replace("~", homedir());
  }
  const trailingSeparator =
    platform !== "win32" && normalizedPath.startsWith("/") ? /\/$/ : /[/\\]$/;
  if (normalizedPath.length > 1 && trailingSeparator.test(normalizedPath)) {
    normalizedPath = normalizedPath.slice(0, -1);
  }
  return canonicalizeProjectPath(normalizedPath, platform);
}

/** A checked `POST /api/projects` body. */
export interface AddProjectRequest {
  /** As typed; `normalizeAddedProjectPath` gives the stored spelling. */
  path: string;
  /** The client's confirmed answer to "this does not exist yet". */
  create: boolean;
  /** False creates a missing folder without a repository. */
  initializeGit: boolean;
  /** Null keeps the path's last component. */
  name: string | null;
  /** Null lets the server allocate one. */
  codeName: string | null;
}

/** Refuses a bad name or code name here, before anything is persisted. */
export function parseAddProjectRequest(body: {
  path?: unknown;
  create?: unknown;
  gitInit?: unknown;
  name?: unknown;
  codeName?: unknown;
}): AddProjectRequest | { error: string } {
  if (!body.path || typeof body.path !== "string") {
    return { error: "path is required" };
  }
  if (body.gitInit !== undefined && typeof body.gitInit !== "boolean") {
    return { error: "gitInit must be a boolean" };
  }
  let name: string | null = null;
  let codeName: string | null = null;
  try {
    if (body.name !== undefined) {
      if (typeof body.name !== "string") {
        return { error: "name must be a string" };
      }
      name = normalizeProjectName(body.name) || null;
    }
    if (body.codeName !== undefined) {
      if (typeof body.codeName !== "string") {
        return { error: "codeName must be a string" };
      }
      codeName = body.codeName.trim()
        ? normalizeProjectCodeName(body.codeName)
        : null;
    }
  } catch (error) {
    if (error instanceof RangeError) return { error: error.message };
    throw error;
  }
  return {
    path: body.path,
    create: body.create === true,
    initializeGit: body.gitInit !== false,
    name,
    codeName,
  };
}
