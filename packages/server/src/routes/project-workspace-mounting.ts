import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import {
  getAllowedFilePaths,
  shouldIncludeProjects,
} from "../middleware/file-access.js";
import type { GlossaryIndexService } from "../projects/glossaryIndexService.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { DirtyFileEditorService } from "../services/DirtyFileEditorService.js";
import type { ProjectFileCompletion } from "../services/projectFileCompletion.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { createConversationContextRoutes } from "./conversation-context.js";
import { createFileOwnerRoutes } from "./file-owner.js";
import { createFilesRoutes } from "./files.js";
import { createGitBrowseRoutes } from "./git-browse.js";
import { createGitFileProjectionRoutes } from "./git-file-projections.js";
import { createGitFileRevisionRoutes } from "./git-file-revision.js";
import { createGitInclusiveToHeadRoutes } from "./git-inclusive-to-head.js";
import { createGitIncomingCommitsRoutes } from "./git-incoming-commits.js";
import { createGitProjectionRoutes } from "./git-projections.js";
import { createGitStatusRoutes } from "./git-status.js";
import { createGitWorkingTreeFilesRoutes } from "./git-working-tree-files.js";
import { createGlossaryArtifactRoutes } from "./glossary-artifacts.js";
import type { createLocalResourcePathPolicy } from "./local-resource-policy.js";
import { createProjectFileCompletionRoutes } from "./project-file-completion.js";
import { createProjectFileViewSearchRoutes } from "./project-file-view-search.js";
import { createToolCommentaryRoutes } from "./tool-commentary.js";

/** The AppOptions services the project workspace routes read. */
interface ProjectWorkspaceMountOptions {
  dirtyFileEditorService?: DirtyFileEditorService;
}

/** createApp locals the project workspace routes read. */
interface ProjectWorkspaceMountDeps {
  scanner: ProjectScanner;
  supervisor: Supervisor;
  glossaryIndexService: GlossaryIndexService;
  projectStoragePolicy: ProjectStoragePolicy;
  localResourcePathPolicy: ReturnType<typeof createLocalResourcePathPolicy>;
  projectFileCompletion: ProjectFileCompletion;
  effectiveDataDir: string;
}

/**
 * Mounts the project file, glossary, git and file-projection routes. They all
 * share the `/api/projects` prefix, so their relative order decides which
 * router answers an overlapping path.
 */
export function mountProjectWorkspaceRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: ProjectWorkspaceMountOptions,
  {
    scanner,
    supervisor,
    glossaryIndexService,
    projectStoragePolicy,
    localResourcePathPolicy,
    projectFileCompletion,
    effectiveDataDir,
  }: ProjectWorkspaceMountDeps,
): void {
  // Files routes (file browser). Absolute/`~` paths go through the shared
  // file-access allow-set (same as the media doors below).
  app.route(
    "/api/projects",
    createFilesRoutes({
      scanner,
      allowedPaths: getAllowedFilePaths,
      includeProjects: shouldIncludeProjects,
    }),
  );

  app.route(
    "/api/projects",
    createGlossaryArtifactRoutes({ scanner, service: glossaryIndexService }),
  );

  // Git status routes
  app.route(
    "/api/projects",
    createGitStatusRoutes({
      scanner,
      dirtyFileEditorService: options.dirtyFileEditorService,
    }),
  );

  // Read-only git browse routes (commit list/diff, blame, search — stage 3)
  app.route(
    "/api/projects",
    createGitBrowseRoutes({ scanner, storagePolicy: projectStoragePolicy }),
  );
  app.route("/api/projects", createGitFileRevisionRoutes({ scanner }));
  app.route("/api/projects", createConversationContextRoutes({ supervisor }));
  app.route(
    "/api/projects",
    createToolCommentaryRoutes({
      scanner,
      resolveAbsoluteFilePaths: localResourcePathPolicy.findAllowedFilePaths,
    }),
  );

  // Current-content inventory and last-fetched incoming history.
  app.route(
    "/api/projects",
    createProjectFileCompletionRoutes({
      scanner,
      dataDir: effectiveDataDir,
      service: projectFileCompletion,
    }),
  );
  app.route(
    "/api/projects",
    createProjectFileViewSearchRoutes({
      scanner,
      service: projectFileCompletion,
      allowedPaths: getAllowedFilePaths,
      includeProjects: shouldIncludeProjects,
    }),
  );
  app.route(
    "/api/projects",
    createGitWorkingTreeFilesRoutes({
      scanner,
      dataDir: effectiveDataDir,
      dirtyFileEditorService: options.dirtyFileEditorService,
      allowedPaths: getAllowedFilePaths,
      includeProjects: shouldIncludeProjects,
    }),
  );
  app.route(
    "/api/projects",
    createFileOwnerRoutes({
      scanner,
      allowedPaths: getAllowedFilePaths,
      includeProjects: shouldIncludeProjects,
    }),
  );
  app.route("/api/projects", createGitIncomingCommitsRoutes({ scanner }));

  // Optional Source Control diff projections.
  app.route("/api/projects", createGitProjectionRoutes({ scanner }));
  app.route("/api/projects", createGitInclusiveToHeadRoutes({ scanner }));

  // Exact worktree projections shared by file links and file viewers.
  app.route("/api/projects", createGitFileProjectionRoutes({ scanner }));
}
