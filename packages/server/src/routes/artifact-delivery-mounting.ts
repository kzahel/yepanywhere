import type { HttpBindings } from "@hono/node-server";
import type { LimitedUserGrants } from "@yep-anywhere/shared";
import type { Hono } from "hono";
import { join } from "node:path";
import { ArtifactServer } from "../artifacts/ArtifactServer.js";
import { VhostAppControl } from "../artifacts/VhostAppControl.js";
import {
  type ArtifactConfig,
  validateArtifactConfig,
} from "../artifacts/config.js";
import { createProjectAppRuntime } from "../artifacts/projectAppRuntime.js";
import type { LimitedUsersService } from "../auth/LimitedUsersService.js";
import type { SessionAccessResolver } from "../auth/sessionAccess.js";
import type { createMediaThumbnailService } from "../media/MediaThumbnailService.js";
import type {
  ProjectMetadataService,
  SessionMetadataService,
} from "../metadata/index.js";
import {
  getAllowedFilePaths,
  shouldIncludeProjects,
} from "../middleware/file-access.js";
import type { ProjectAppStore } from "../projects/ProjectAppStore.js";
import { TailscaleFunnel } from "../projects/TailscaleFunnel.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { isProviderRuntimeHostAvailable } from "../sdk/providers/index.js";
import { ArtifactRebuildService } from "../services/ArtifactRebuildService.js";
import type { DirtyFileEditorService } from "../services/DirtyFileEditorService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import { listSandboxPrivateTempRoots } from "../session-sandbox.js";
import type { EventBus } from "../watcher/index.js";
import { createArtifactFilesRoutes } from "./artifact-files.js";
import { createArtifactPreviewRoutes } from "./artifact-previews.js";
import { createArtifactConfigWriter } from "./artifactConfigWriter.js";
import { createArtifactRoutes } from "./artifacts.js";
import { createFileEditRoutes } from "./file-edit.js";
import {
  createLocalResourcePathPolicy,
  isPathInsideDirectory,
} from "./local-resource-policy.js";
import { createProjectAccessRoutes } from "./project-access.js";
import { createProjectAppRoutes } from "./project-app.js";
import { createSessionLocalFileRoutes } from "./session-local-files.js";
import { createSessionPathScopeResolver } from "./session-path-scope.js";
import { createVhostAccessRoutes } from "./vhostAccess.js";
import { createVhostAppRoutes } from "./vhostApps.js";
import { createVhostOauthRoutes } from "./vhostOauth.js";
import { createVhostSiteRoutes } from "./vhostSites.js";

/** The AppOptions values artifact delivery reads. */
interface ArtifactDeliveryMountOptions {
  artifacts?: ArtifactConfig;
  eventBus?: EventBus;
  sessionMetadataService?: SessionMetadataService;
  projectMetadataService?: ProjectMetadataService;
  dirtyFileEditorService?: DirtyFileEditorService;
  serverSettingsService?: ServerSettingsService;
}

/** createApp locals the artifact routes read. */
interface ArtifactDeliveryMountDeps {
  scanner: ProjectScanner;
  effectiveDataDir: string;
  localResourcePathPolicy: ReturnType<typeof createLocalResourcePathPolicy>;
  projectAppStore: ProjectAppStore;
  limitedUsersService: LimitedUsersService | undefined;
  getActiveLimitedGrants: (username: string) => LimitedUserGrants | null;
  sessionAccessResolver: SessionAccessResolver;
  mediaThumbnails: ReturnType<typeof createMediaThumbnailService>;
}

/**
 * Builds the artifact server and project app runtime, and mounts the routes
 * that serve through them: previews, project apps, vhosts, artifact files,
 * session-scoped local files and file edits. The caller closes the previews,
 * the project apps and the server.
 */
export function mountArtifactDeliveryRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: ArtifactDeliveryMountOptions,
  {
    scanner,
    effectiveDataDir,
    localResourcePathPolicy,
    projectAppStore,
    limitedUsersService,
    getActiveLimitedGrants,
    sessionAccessResolver,
    mediaThumbnails,
  }: ArtifactDeliveryMountDeps,
) {
  const artifactConfig = options.artifacts ??
    options.serverSettingsService?.getSetting("artifactViewer") ?? {
      port: 4402,
    };
  const sandboxStateRoot = join(effectiveDataDir, "session-sandboxes");
  const artifactServer = new ArtifactServer(
    validateArtifactConfig(artifactConfig),
    // Artifact reads also admit sandboxes' private /tmp scratch, where a
    // sandboxed session writes what it wants to show; the session-scoped
    // grant route confines a limited user to their own session's.
    createLocalResourcePathPolicy({
      allowedPaths: () => [
        ...getAllowedFilePaths(),
        ...listSandboxPrivateTempRoots(sandboxStateRoot),
      ],
      scanner,
      includeProjects: shouldIncludeProjects,
    }),
    {
      stateDir: join(effectiveDataDir, "artifacts"),
      // An owning grant may never delete YA's own state or the checkout it
      // runs from, however the request was phrased.
      protectedPaths: [effectiveDataDir, process.cwd()],
    },
  );
  // Paths as a session names them: a sandboxed session's /tmp is its own.
  // Shared by the session-scoped file reads below and the artifact grant.
  const sessionPathScope = createSessionPathScopeResolver({
    sessionMetadataService: options.sessionMetadataService,
    sandboxStateRoot,
    allowedPaths: getAllowedFilePaths,
    includeProjects: shouldIncludeProjects,
  });
  const artifactPreviews = createArtifactPreviewRoutes({
    policy: localResourcePathPolicy,
    scope: sessionPathScope,
    scanner,
  });
  app.route("/api", artifactPreviews.routes);
  const projectApps = createProjectAppRuntime({
    dataDir: effectiveDataDir,
    hosted: isProviderRuntimeHostAvailable(),
    scanner,
    store: projectAppStore,
    artifacts: artifactServer,
    activeGrants: getActiveLimitedGrants,
  });
  artifactServer.setProjectAppDelivery(projectApps.delivery);
  app.route(
    "/api",
    createProjectAppRoutes({
      scanner,
      store: projectAppStore,
      services: projectApps.services,
      artifacts: artifactServer,
      sessionAccess: sessionAccessResolver,
      sessionPathScope,
      activeGrants: getActiveLimitedGrants,
      delivery: projectApps.delivery,
      autoStart: projectApps.autoStart,
      hostPorts: projectApps.hostPorts,
      funnel: new TailscaleFunnel(),
      onVisibilityChanged: (projectId) =>
        options.eventBus?.emit({
          type: "projects-changed",
          projectIds: [projectId],
          timestamp: new Date().toISOString(),
        }),
      openService: (projectId, audience) =>
        projectApps.delivery.open(projectId, audience),
    }),
  );
  if (limitedUsersService && options.projectMetadataService) {
    app.route(
      "/api",
      createProjectAccessRoutes({
        scanner,
        limitedUsers: limitedUsersService,
        metadata: options.projectMetadataService,
      }),
    );
  }
  // Settings saves and file vhost claims change one configuration in turn.
  artifactServer.setFileSiteAdmission((site) => {
    if (!site.ownerUsername) return true;
    const grants = getActiveLimitedGrants(site.ownerUsername);
    return (
      !!grants &&
      grants.allowPublicApps === true &&
      !!site.projectId &&
      grants.newSessionProjects.includes(site.projectId) &&
      (site.public === true || grants.allowPrivateAppLinks !== false)
    );
  });
  const artifactConfigWriter = createArtifactConfigWriter({
    server: artifactServer,
    settings: options.serverSettingsService,
    locked: options.artifacts !== undefined,
  });
  app.route(
    "/api",
    createVhostSiteRoutes({
      server: artifactServer,
      scanner,
      writer: artifactConfigWriter,
      activeGrants: getActiveLimitedGrants,
    }),
  );
  app.route(
    "/api",
    createArtifactFilesRoutes({
      server: artifactServer,
      scanner,
      policy: localResourcePathPolicy,
    }),
  );
  app.route(
    "/api",
    createArtifactRoutes({
      server: artifactServer,
      scanner,
      settings: options.serverSettingsService,
      locked: options.artifacts !== undefined,
      writer: artifactConfigWriter,
      onArtifactCreated: async (path, projectId) => {
        const candidates = projectId
          ? [await scanner.getProject(projectId)]
          : await scanner.listProjects();
        const project = candidates
          .filter((candidate) => candidate !== null)
          .filter((candidate) => isPathInsideDirectory(path, candidate.path))
          .sort((left, right) => right.path.length - left.path.length)[0];
        if (project) await projectAppStore.associate(project.id, path);
      },
    }),
  );
  app.route(
    "/api",
    createSessionLocalFileRoutes({
      allowedPaths: getAllowedFilePaths,
      includeProjects: shouldIncludeProjects,
      scanner,
      scope: sessionPathScope,
      thumbnails: mediaThumbnails,
      artifactServer,
      onArtifactCreated: async (sessionId, path) => {
        const session = await sessionAccessResolver.resolve(sessionId);
        if (session && (await scanner.getProject(session.projectId)))
          await projectAppStore.associate(session.projectId, path, sessionId);
      },
    }),
  );
  app.route(
    "/api",
    createFileEditRoutes({
      policy: localResourcePathPolicy,
      scanner,
      resolveArtifactUrl: (url) => artifactServer.resolveSourceUrl(url),
      isWritePending: async (path) =>
        (await options.dirtyFileEditorService?.isWritePending(path)) ?? false,
      rebuild: new ArtifactRebuildService(
        join(effectiveDataDir, "artifact-rebuild"),
      ),
    }),
  );
  const vhostAppControl = new VhostAppControl(
    () => artifactServer.config.vhosts ?? [],
  );
  app.route("/api", createVhostAppRoutes(vhostAppControl));
  app.route("/api", createVhostAccessRoutes(artifactServer));
  app.route("/api", createVhostOauthRoutes(artifactServer));
  return { artifactServer, sessionPathScope, artifactPreviews, projectApps };
}
