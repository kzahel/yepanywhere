import { isUrlProjectId } from "@yep-anywhere/shared";
import type { Context } from "hono";
import type { ProjectScanner } from "../projects/scanner.js";
import {
  findFileProject,
  findProjectFolder,
} from "../projects/worktree-file-folder.js";

/**
 * Resolve a route's `:projectId` param to its filesystem path, or the error
 * Response to return as-is. The one validation + lookup shared by the
 * project-scoped route files (git browse, review comments, ...). An id may name
 * a linked worktree of a project, whose own files the request then reads.
 */
export function resolveProjectPath(
  c: Context,
  scanner: ProjectScanner,
): Promise<string | Response> {
  return resolveProject(c, scanner, findFileProject);
}

/**
 * The same for a route that reads the folder itself, and so has nothing to
 * answer once it is gone. Saved reviews and comments outlive theirs.
 */
export function resolveProjectFolder(
  c: Context,
  scanner: ProjectScanner,
): Promise<string | Response> {
  return resolveProject(c, scanner, findProjectFolder);
}

async function resolveProject(
  c: Context,
  scanner: ProjectScanner,
  find: typeof findFileProject,
): Promise<string | Response> {
  const projectId = c.req.param("projectId");
  if (!projectId || !isUrlProjectId(projectId)) {
    return c.json({ error: "Invalid project ID format" }, 400);
  }
  const project = await find(scanner, projectId);
  if (!project) return c.json({ error: "Project not found" }, 404);
  return project.path;
}
