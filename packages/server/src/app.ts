import { readProjectCardGroups } from "./services/retained-session-query.js";
import type { AppResult } from "./app-result.js";
import type { AppOptions } from "./app-options.js";
import {
  createLimitedUserAccess,
  createKnownProjectsForGrants,
} from "./auth/limited-user-access.js";
import { startSessionNotifiers } from "./push/session-notifiers.js";
import { configureProviderRuntimeSettings } from "./sdk/provider-runtime-settings.js";
import { createRendezServices } from "./services/rendez-services.js";
import { createSafeRestartService } from "./services/safe-restart-wiring.js";
import { createStoredSessionFiles } from "./sessions/stored-session-files.js";
import { createAppSupervisor } from "./supervisor/supervisor-construction.js";
import { createClaudeTranscriptCache } from "./sessions/claude-transcript-cache.js";
import { createSessionReaders } from "./sessions/session-readers.js";
import { createTranscriptDiscovery } from "./sessions/transcript-discovery.js";
import { createSessionRelationshipServices } from "./sessions/session-relationship-services.js";
import { createSessionSummaryReads } from "./sessions/session-summary-reads.js";
import { createSessionWakeService } from "./services/session-wake-delivery.js";
import { createProjectQueueScheduler } from "./services/project-queue-scheduling.js";
import {
  catalogConversationRows,
  createCatalogConversationSubscriptions,
} from "./conversation/catalog-conversation-subscriptions.js";
import { ConversationFiles } from "./conversation/conversation-files.js";
import { createConversationRowReader } from "./conversation/provider-conversation-source.js";
import { createLocalAgentApi } from "./core-api/local-agent-api.js";
import { AuthorizedRelationshipSource } from "./sessions/authorized-relationship-source.js";
import type { ApiReceiptStore } from "./core-api/receipt-store.js";
import { profileSessionRelationships } from "./sessions/SessionRelationshipWriter.js";
import type { SessionCommands } from "./core-api/session-commands.js";
import { CoreApiError, type ApiReadPort } from "./core-api/service.js";
import { readServerIdentity } from "./core-api/server-identity.js";
import { createV0Routes } from "./routes/v0/index.js";
import { readClaudeAiLogin } from "./sdk/providers/claude-executable.js";
import { mountAgentAuthRouterRoutes } from "./routes/agent-auth-router.js";
import { DraftStore } from "./drafts/DraftStore.js";
import { deliveredUserTurns } from "./metadata/non-human-user-turn.js";
import { createDraftRoutes } from "./routes/drafts.js";
import type { ConversationSubscriptions } from "./conversation/conversation-subscriptions.js";
import { retireLegacyComputerControl } from "./machine-control/legacy-retirement.js";
import { mountMachineControl } from "./routes/machine-control.js";
import type { HttpBindings } from "@hono/node-server";
import type { ArtifactServer } from "./artifacts/ArtifactServer.js";
import {
  createSessionAppRoutes,
  sessionAppBrokerSocket,
} from "./routes/sessionApps.js";
import { createMcpAppRoutes } from "./routes/mcpApps.js";
import {
  isArtifactHost,
  isArtifactOrigin,
  isVhostHost,
  isVhostOrigin,
} from "./middleware/allowed-hosts.js";
import { RESPONSE_ALREADY_SENT } from "@hono/node-server/utils/response";
import {
  DEFAULT_CLEARLOOP_INACTIVITY_SECONDS,
  clampClearloopInactivitySeconds,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { join } from "node:path";
import { createPdfjsRoutes } from "./routes/pdfjs.js";
import {
  createLimitedUsersMiddleware,
  operatorPrincipal,
} from "./middleware/limited-users.js";
import { createUsersRoutes } from "./routes/users.js";
import { createAuthRoutes, SESSION_COOKIE_NAME } from "./auth/routes.js";
import { getCookie as getRequestCookie } from "hono/cookie";
import { createProjectTemplateSourceRoutes } from "./routes/project-template-source.js";
import { createProjectTemplateRoutes } from "./routes/project-templates.js";
import { TemplateSourceService } from "./projects/TemplateSourceService.js";
import { TemplateCreationService } from "./projects/TemplateCreationService.js";
import { createRemoteAccessRoutes } from "./remote-access/index.js";
import { createSecurityClientRoutes } from "./routes/security-clients.js";
import { createNativePushRoutes } from "./routes/native-push.js";
import { CodexUpdateChecker } from "./services/CodexUpdateChecker.js";
import { createCodexUpdateRoutes } from "./routes/codex-updates.js";
import { ProjectAppStore } from "./projects/ProjectAppStore.js";
import { ToolResultMediaStore } from "./media/ToolResultMediaStore.js";
import { AgentServerTokens } from "./auth/AgentServerTokens.js";
import { createAuthMiddleware } from "./middleware/auth.js";
import { structuredErrorHandler } from "./middleware/error-handler.js";
import {
  getAllowedFilePaths,
  shouldIncludeProjects,
} from "./middleware/file-access.js";
import {
  corsMiddleware,
  hostCheckMiddleware,
  requireCustomHeader,
} from "./middleware/security.js";
import { CODEX_SESSIONS_DIR } from "./projects/codex-scanner.js";
import { GlossaryIndexService } from "./projects/glossaryIndexService.js";
import {
  GROK_SESSIONS_DIR,
  PI_SESSIONS_DIR,
  getProjectName,
  type ProjectDisplayNameResolver,
  decodeProjectId,
} from "./projects/paths.js";
import { ProjectScanner } from "./projects/scanner.js";
import type { InactivityPushNotifier, PushNotifier } from "./push/index.js";
import { ProjectStoragePolicy } from "./projects/projectStoragePolicy.js";
import { settleGitAuthorPaletteRefreshes } from "./git/authorPalette.js";
import {
  createBrowserDebugAgentRoutes,
  createBrowserDebugClientRoutes,
} from "./routes/browser-debug.js";
import { createDesktopBootstrapRoutes } from "./routes/desktop-bootstrap.js";
import { createProjectBossRoutes } from "./routes/project-boss.js";
import {
  apiLaunchDefaults,
  createProjectBossService,
  sessionBossSources,
} from "./services/project-boss-runtime.js";
import { BangCommandService } from "./services/BangCommandService.js";
import {
  type ClearloopBadgeResolver,
  ClearloopService,
} from "./services/ClearloopService.js";
import { ProjectFileCompletion } from "./services/projectFileCompletion.js";
import { createGlobalSessionsRoutes } from "./routes/global-sessions.js";
import {
  getActiveSessionIndexOptions,
  isSessionAutoArchived,
} from "./routes/session-list-options.js";
import {
  catalogNativeSessionId,
  RetainedSessionCollections,
} from "./services/RetainedSessionCollections.js";
import { createCollectionCatalogAdapters } from "./sessions/catalog-adapters/collection-catalog-adapters.js";
import { metadataForNativeCatalogRow } from "./sessions/catalog-identity.js";
import { providerCatalogFamily } from "./sessions/provider-catalog-family.js";
import { health } from "./routes/health.js";
import { createInboxRoutes } from "./routes/inbox.js";
import {
  createGlobalProjectQueueRoutes,
  createProjectQueueRoutes,
} from "./routes/project-queue.js";
import { createProjectsRoutes } from "./routes/projects.js";
import { createProvidersRoutes } from "./routes/providers.js";
import { mountIssueAssociations } from "./routes/issue-association-mounting.js";
import { mountSpeechVocabulary } from "./routes/speech-vocabulary-mounting.js";
import { mountProjectWorkspaceRoutes } from "./routes/project-workspace-mounting.js";
import { mountPublicShareRoutes } from "./routes/public-share-mounting.js";
import { mountArtifactDeliveryRoutes } from "./routes/artifact-delivery-mounting.js";
import { mountClientChannelRoutes } from "./routes/client-channel-mounting.js";
import { mountPeerRoutes } from "./routes/peer-mounting.js";
import { mountProcessRoutes } from "./routes/process-mounting.js";
import { mountServerAdministrationRoutes } from "./routes/server-administration-mounting.js";
import { mountSessionControlRoutes } from "./routes/session-control-mounting.js";
import { mountSettingsRoutes } from "./routes/settings-mounting.js";
import { mountSourceReviewRoutes } from "./routes/source-review-mounting.js";
import { createRecentsRoutes } from "./routes/recents.js";
import { createSessionWakeRoutes } from "./routes/session-wake.js";
import { createSharingRoutes } from "./routes/sharing.js";
import { createMediaThumbnailService } from "./media/MediaThumbnailService.js";
import { createMediaGalleryRuntime } from "./media/media-gallery-runtime.js";
import { createLocalResourcePathPolicy } from "./routes/local-resource-policy.js";
import { DiscoverySqliteService } from "./storage/discovery-sqlite.js";
import { createProviderHostRoutes } from "./routes/provider-host.js";
import { AttachmentStagingService } from "./uploads/AttachmentStagingService.js";
import {
  BrowserDebugService,
  createBrowserDebugCallerToken,
} from "./services/BrowserDebugService.js";
import { PdfjsAssetCache } from "./services/PdfjsAssetCache.js";
import { createRendezComposeRoutes } from "./routes/rendez-compose.js";
import { getLogger } from "./logging/logger.js";
import { serverAdmissionMiddleware } from "./server-restart-control.js";
import { serverAgentApiAdmission } from "./server-agent-api-admission.js";
import { nativeCatalogAdapters } from "./sessions/catalog-adapters/native-catalog-registry.js";
import { ExternalSessionTracker } from "./supervisor/ExternalSessionTracker.js";
import { createObservedSessionResolver } from "./supervisor/observed-native-session.js";
import type { Supervisor } from "./supervisor/Supervisor.js";
import { FocusedSessionWatchManager } from "./watcher/index.js";

export type { AppOptions, AppResult };

export function createApp(options: AppOptions): AppResult {
  const sessionReadLifetime = new AbortController();
  let artifactServer: ArtifactServer;
  let supervisor!: Supervisor;
  configureProviderRuntimeSettings(options);
  const codexSessionsDir = options.codexSessionsDir ?? CODEX_SESSIONS_DIR;
  const grokSessionsDir = options.grokSessionsDir ?? GROK_SESSIONS_DIR;
  const piSessionsDir = options.piSessionsDir ?? PI_SESSIONS_DIR;

  const app = new Hono<{ Bindings: HttpBindings }>();
  app.use("*", serverAdmissionMiddleware);
  app.use("*", async (c, next) => {
    const host = c.req.header("Host") ?? new URL(c.req.url).host;
    const dispatched = await artifactServer?.dispatchHost(
      c.req.raw,
      c.env?.incoming?.socket?.remoteAddress,
    );
    if (dispatched) return dispatched;
    if (
      isArtifactHost(host) ||
      isVhostHost(host) ||
      isArtifactOrigin(c.req.header("Origin")) ||
      isVhostOrigin(c.req.header("Origin"))
    )
      return c.json({ error: "Artifact documents cannot access YA" }, 403);
    await next();
    return;
  });
  if (options.desktopBootstrapService) {
    app.route(
      "/desktop-bootstrap",
      createDesktopBootstrapRoutes(options.desktopBootstrapService),
    );
  }
  // Unhandled route throws — including from every mounted sub-app, whose
  // errors Hono routes here rather than to the sub-app — return structured
  // JSON instead of an opaque empty 500.
  app.onError(structuredErrorHandler);
  const effectiveDataDir =
    options.dataDir ??
    join(process.env.HOME ?? process.env.USERPROFILE ?? ".", ".yep-anywhere");
  const mediaThumbnails = createMediaThumbnailService(effectiveDataDir);
  const projectAppStore = new ProjectAppStore(effectiveDataDir);
  const legacyRetirement = options.serverSettingsService
    ? retireLegacyComputerControl(
        options.serverSettingsService,
        effectiveDataDir,
      )
        .then((result) => {
          if (result.state === "pending")
            console.warn(
              "[Machine Control] Old YA component cleanup needs attention; it remains disabled. Restart YA to retry. Independent MC desktop access is unchanged.",
            );
        })
        .catch(() => {
          console.warn(
            "[Machine Control] Could not persist old component retirement; legacy launches remain unavailable. Restart YA to retry.",
          );
        })
    : Promise.resolve();
  const ownsDiscoverySqlite = !options.discoverySqlite;
  const discoverySqlite =
    options.discoverySqlite ??
    new DiscoverySqliteService({ dataDir: effectiveDataDir });
  let publicServerId: string;
  let agentApiController: { read: ApiReadPort } | undefined;
  let apiCommands: SessionCommands | undefined;
  let apiReceipts: ApiReceiptStore | undefined;
  try {
    publicServerId = readServerIdentity(discoverySqlite.getDatabase());
  } catch (error) {
    if (ownsDiscoverySqlite) discoverySqlite.close();
    throw error;
  }
  let draftStore: DraftStore | undefined;
  // Embedders can supply metadata on another connection to this same profile.
  // Share statements by exact connection; each source's graph write remains in
  // its own transaction, while both connections read the same committed SQL.
  const sessionRelationships = profileSessionRelationships(
    discoverySqlite.getDatabase(),
    publicServerId,
  );
  const authorizedRelationships = new AuthorizedRelationshipSource(
    discoverySqlite.getDatabase(),
    () => sessionRelationships.index,
  );
  try {
    draftStore = new DraftStore(discoverySqlite.getDatabase());
  } catch (error) {
    console.warn("[DraftSync] Storage unavailable:", error);
  }
  const draftCleanup = draftStore
    ? setInterval(() => {
        try {
          draftStore?.cleanup();
        } catch (error) {
          console.warn("[DraftSync] Cleanup failed:", error);
        }
      }, 60_000)
    : undefined;
  draftCleanup?.unref();
  const projectStoragePolicy =
    options.projectStoragePolicy ??
    new ProjectStoragePolicy({
      dataDir: effectiveDataDir,
      getMode: () =>
        options.serverSettingsService?.getSetting("projectDirectoryStorage") ??
        "app-data",
    });
  const attachmentStagingService =
    options.attachmentStagingService ??
    new AttachmentStagingService({
      dataDir: options.dataDir,
      maxUploadSizeBytes: options.maxUploadSizeBytes,
      storagePolicy: projectStoragePolicy,
    });
  if (draftStore)
    attachmentStagingService.setDraftProtection(
      (username, id) => draftStore?.protects(username ?? "", id) ?? false,
    );
  options.projectQueueService?.setAttachmentStagingService(
    attachmentStagingService,
  );

  // Compress API responses (gzip/deflate). Large session payloads — multi-MB
  // Codex transcripts — otherwise cross slow first-mile links uncompressed:
  // Cloudflare-tunnel and Tailscale/LAN clients have nothing compressing the
  // origin→edge hop (Cloudflare only compresses edge→browser, and cloudflared
  // ships the origin response raw). Browsers send Accept-Encoding and decompress
  // transparently, so no client changes are needed; the relay path compresses
  // separately. The middleware safely skips WebSocket upgrades, SSE
  // (text/event-stream), already-encoded responses, and sub-1KB bodies. It is a
  // no-op for internal app.fetch() calls (relayed requests) which send no
  // Accept-Encoding, but public-share links opened directly in a browser DO send
  // it — and /public-api/shares/sessions/* serves the same multi-MB session JSON
  // — so that prefix is covered too. Registered first so it wraps the response.
  app.use("/v0/*", compress());
  app.use("/v0/*", hostCheckMiddleware);
  app.use("/v0/*", corsMiddleware);
  app.use("/v0/*", requireCustomHeader);
  app.use("/api/*", compress());
  app.use("/public-api/*", compress());

  // Security middleware: host validation, CORS, custom header requirement
  app.use("/api/*", hostCheckMiddleware);
  app.use("/api/*", corsMiddleware);
  app.use("/api/*", requireCustomHeader);

  // Operator API tokens for unsandboxed superuser agent sessions
  // (topics/agent-session-access.md § Operator API token). Turning the
  // setting off revokes every token, so turning it on again revives none.
  const agentServerTokens = new AgentServerTokens(
    () =>
      options.serverSettingsService?.getSetting("agentServerAccessEnabled") ===
      true,
  );
  options.serverSettingsService?.onSettingsChanged((settings, previous) => {
    if (
      previous.agentServerAccessEnabled &&
      !settings.agentServerAccessEnabled
    ) {
      agentServerTokens.revokeAll();
    }
  });

  // Auth middleware (if authService is provided)
  // The middleware checks authService.isEnabled() dynamically
  if (options.authService) {
    const apiAuth = createAuthMiddleware({
      authService: options.authService,
      authDisabled: options.authDisabled,
      desktopAuthToken: options.desktopAuthToken,
      desktopBootstrapService: options.desktopBootstrapService,
      agentServerTokens,
    });
    app.use("/v0/*", apiAuth);
    app.use("/api/*", apiAuth);
  }

  /*
   * Limited users (topics/limited-users.md § Delivery v1). The middleware
   * resolves the acting principal for every request and, when that is a
   * limited user, refuses anything outside their grants — by default, so a
   * route added later is unreachable for them until it is listed.
   */
  const limitedUsersService = options.limitedUsersService;
  // The projects a directory grant can cover, for surfaces that list a user's
  // projects. Bound once the scanner exists; per-project checks decode the
  // project's path from its id and need no list.
  let knownProjectsForGrants: () => Iterable<{ id: string; path: string }> =
    () => [];
  const {
    isLimitedUsersEnabled,
    getActiveLimitedGrants,
    sessionAccessResolver,
    identityAccess,
  } = createLimitedUserAccess(options, {
    sessionReadLifetime,
    getKnownProjects: () => knownProjectsForGrants(),
    getSupervisor: () => supervisor,
    getRetainedCollections: () => retainedCollections,
  });
  if (limitedUsersService && options.authService) {
    const authService = options.authService;
    const v0Principal = createLimitedUsersMiddleware({
      getActiveGrants: getActiveLimitedGrants,
      getHiddenProjectIds: (username) =>
        projectAppStore.hiddenProjectIds(username),
      sessionAccess: sessionAccessResolver,
      getSuperuserIdentity: () =>
        options.remoteAccessService?.getUsername() ?? null,
      getCookieSessionUsername: async (c) =>
        authService.getSessionUsername(
          getRequestCookie(c, SESSION_COOKIE_NAME),
        ),
      getCookieSecret: () => authService.getCookieSecret(),
    });
    app.use("/v0/*", v0Principal);
    app.use("/api/*", v0Principal);
    app.route(
      "/api/users",
      createUsersRoutes({
        forgetDrafts: (username) => draftStore?.deleteOwner(username),
        limitedUsers: limitedUsersService,
        authService,
        isEnabled: isLimitedUsersEnabled,
        setEnabled: async (enabled) => {
          await options.serverSettingsService?.updateSettings({
            limitedUsersEnabled: enabled,
          });
        },
        ...(options.userUsageService
          ? { userUsage: options.userUsageService }
          : {}),
        revokeUserLogins: async (username) => {
          await authService.invalidateUserSessions(username);
          // Relay sessions are keyed by SRP identity, and a limited name equal
          // to the superuser's relay identity logs in as the superuser.
          if (username === options.remoteAccessService?.getUsername()) return;
          await options.remoteSessionService?.invalidateUserSessions(username);
        },
        revokeRelaySession: async (sessionId) => {
          await options.remoteSessionService?.deleteSession(sessionId);
        },
      }),
    );
  }

  if (!limitedUsersService || !options.authService) {
    app.use("/v0/*", operatorPrincipal);
    app.use("/api/peers/*", operatorPrincipal);
    app.use("/api/media", operatorPrincipal);
    app.use("/api/media/*", operatorPrincipal);
  }

  // Mount /api routers only after the security and auth middleware above:
  // Hono runs only the middleware registered before a route, so an earlier
  // mount answers without them (test/auth/api-auth-boundary.test.ts).
  const machineControlMounted = mountMachineControl(app, options);
  const templateSources = new TemplateSourceService(effectiveDataDir);
  const templateCreations = new TemplateCreationService(
    effectiveDataDir,
    templateSources,
  );
  // Restore the creator a queued preparation start failed to record, so the
  // session reaches its user's sidebar group and ownership-based reads.
  if (options.sessionMetadataService) {
    const metadata = options.sessionMetadataService;
    void templateCreations
      .startedSessionOwners()
      .then(async (owners) => {
        for (const { sessionId, ownerUsername } of owners) {
          if (metadata.getMetadata(sessionId)?.createdByUser) continue;
          await metadata.recordSessionCreator(sessionId, ownerUsername);
        }
      })
      .catch((error: unknown) => {
        console.error(
          "[TemplateCreation] Failed to restore preparation session creators:",
          error,
        );
      });
  }
  app.route(
    "/api",
    createProjectTemplateSourceRoutes(effectiveDataDir, templateSources),
  );
  app.route(
    "/api",
    createProjectTemplateRoutes(
      templateSources,
      templateCreations,
      async (context, path, body, method = "POST") => {
        const headers = new Headers(context.req.raw.headers);
        headers.set("Content-Type", "application/json");
        headers.delete("Content-Length");
        // In-process responses are consumed directly, without fetch's decompression.
        headers.delete("Accept-Encoding");
        return app.request(
          new Request(new URL(path, context.req.url), {
            method,
            headers,
            // The dispatcher accepts only POST | PUT, defaulting to POST;
            // Oxlint's no-invalid-fetch-options incorrectly assumes GET here.
            body: JSON.stringify(body),
          }),
          undefined,
          context.env,
        );
      },
      getActiveLimitedGrants,
    ),
  );
  app.route("/api", createPdfjsRoutes(new PdfjsAssetCache(effectiveDataDir)));
  // Auth routes (always mounted if authService is provided)
  // This allows checking auth status and enabling/disabling from settings
  if (options.authService) {
    app.route(
      "/api/auth",
      createAuthRoutes({
        authService: options.authService,
        authDisabled: options.authDisabled,
        desktopAuthToken: options.desktopAuthToken,
        desktopBootstrapService: options.desktopBootstrapService,
        limitedUsers: limitedUsersService,
        isLimitedUsersEnabled,
        getOwnerRelayUsername: () =>
          options.remoteAccessService?.getUsername() ?? null,
      }),
    );
  }

  // Remote access routes (SRP authentication for relay)
  if (options.remoteAccessService) {
    const callbackHolder = options.relayConfigCallbackHolder;
    app.route(
      "/api/remote-access",
      createRemoteAccessRoutes({
        remoteAccessService: options.remoteAccessService,
        remoteSessionService: options.remoteSessionService,
        relayClientService: options.relayClientService,
        onRelayConfigChanged: callbackHolder
          ? () => callbackHolder.callback?.() ?? Promise.resolve()
          : undefined,
      }),
    );
  }

  if (options.securityClientService) {
    app.route("/", createSecurityClientRoutes(options.securityClientService));
    if (options.nativePushService)
      app.route(
        "/",
        createNativePushRoutes(
          options.securityClientService,
          options.nativePushService,
        ),
      );
  }

  // Create dependencies
  const { getCodexDiscoveryIndex, codexScanner, claudeSandboxSessionDirs } =
    createTranscriptDiscovery(options, {
      codexSessionsDir,
      effectiveDataDir,
    });
  let retainedCollections: RetainedSessionCollections | undefined;
  const getCatalogFamilies =
    options.getCatalogFamilies ??
    (() =>
      (options.sessionMetadataService?.getRecordedProviders() ?? []).map(
        providerCatalogFamily,
      ));
  const nativeStores = () =>
    nativeCatalogAdapters(getCatalogFamilies(), {
      grokSessionsDir,
      piSessionsDir,
      antigravitySessionsDir: options.antigravitySessionsDir,
    });
  const scanner = new ProjectScanner({
    catalogProjects: {
      read: (refresh) =>
        retainedCollections?.readProjects(refresh) ??
        Promise.resolve({ projects: [], complete: false, version: "starting" }),
      invalidate: () => retainedCollections?.invalidate(),
      peekProject: (id) => retainedCollections?.peekProject(id),
      peek: () =>
        retainedCollections?.peekProjects() ?? {
          projects: [],
          complete: false,
          version: "starting",
        },
    },
    getSandboxSessionDirs: claudeSandboxSessionDirs,
    projectsDir: options.projectsDir,
    codexScanner,
    codexSessionsDir,
    waitForProjectWatchStartup: () =>
      options.waitForProjectWatchStartup?.(sessionReadLifetime.signal),
    getProviderObservationEpoch: options.getProviderObservationEpoch,
    projectFactsDatabase: discoverySqlite.getDatabase(),
    projectMetadataService: options.projectMetadataService,
    eventBus: options.eventBus,
    cacheTtlMs: options.projectScanCacheTtlMs,
  });
  // Restore retained rows and start bounded discovery while the server starts,
  // so the first route bootstrap consumes prepared state instead of owning it.
  // The scanner retains refresh failures and drains this work during disposal.
  void scanner.refreshRetainedProjects();
  knownProjectsForGrants = createKnownProjectsForGrants(options, {
    scanner,
    sessionReadLifetime,
  });
  const glossaryIndexService = new GlossaryIndexService();
  const localResourcePathPolicy = createLocalResourcePathPolicy({
    allowedPaths: getAllowedFilePaths,
    scanner,
    includeProjects: shouldIncludeProjects,
  });
  const artifactDelivery = mountArtifactDeliveryRoutes(app, options, {
    scanner,
    effectiveDataDir,
    localResourcePathPolicy,
    projectAppStore,
    limitedUsersService,
    getActiveLimitedGrants,
    sessionAccessResolver,
    mediaThumbnails,
  });
  const { sessionPathScope, artifactPreviews, projectApps } = artifactDelivery;
  artifactServer = artifactDelivery.artifactServer;
  // Sandboxed sessions' loopback servers, through their port brokers. The
  // supervisor is assigned later; both callbacks run only at request time.
  artifactServer.setSessionAppUpstream((sessionId) =>
    sessionAppBrokerSocket(supervisor.getProcessForSession(sessionId)),
  );
  app.route(
    "/api",
    createSessionAppRoutes({
      getArtifactServer: () => artifactServer,
      getProcessForSession: (sessionId) =>
        supervisor.getProcessForSession(sessionId),
    }),
  );
  app.route(
    "/api",
    createMcpAppRoutes({
      getProcessForSession: (sessionId) =>
        supervisor.getProcessForSession(sessionId),
      isEnabled: () =>
        options.serverSettingsService?.getSetting("mcpAppViews") === true,
    }),
  );
  // Both callbacks run only at request time; the readers are created below.
  const { providerSourceRoots, resolveStoredSessionFile } =
    createStoredSessionFiles(options, {
      scanner,
      sessionReadLifetime,
      readerFactory: (project, native) => readerFactory(project, native),
      sessionProviderResolutionDeps: () => sessionProviderResolutionDeps(),
    });
  const toolResultMediaStore = new ToolResultMediaStore({
    dataDir: options.dataDir,
    storagePolicy: projectStoragePolicy,
    shouldPreserveLiveMedia: () =>
      options.serverSettingsService?.getSetting(
        "toolResultMediaPreservation",
      ) === "preserve",
    resolveSourcePath: async (absolutePath) => {
      const resolved =
        await localResourcePathPolicy.resolveAllowedFilePath(absolutePath);
      return resolved.ok ? resolved.file.resolvedPath : null;
    },
    providerSourceRoots,
  });
  const bangCommandService =
    options.sessionMetadataService && options.dataDir
      ? new BangCommandService({
          dataDir: options.dataDir,
          sessionMetadataService: options.sessionMetadataService,
          eventBus: options.eventBus,
        })
      : null;
  const {
    relationshipRead,
    relationshipReconciliation,
    providerChildRelationships,
    harnessRelationships,
    providerObservations,
  } = createSessionRelationshipServices(options, {
    discoverySqlite,
    publicServerId,
    authorizedRelationships,
    sessionRelationships,
    sessionReadLifetime,
    resolveReceiptId: (id) => apiReceipts!.resolveId(id),
  });
  const projectFileCompletion = new ProjectFileCompletion(effectiveDataDir, {
    eventBus: options.eventBus,
  });
  const claudeTranscripts = createClaudeTranscriptCache(
    discoverySqlite.getCacheDatabase(),
  );
  const focusedSessionWatchManager = new FocusedSessionWatchManager({
    scanner,
    codexScanner,
    resolveStoredSessionFile,
  });
  let conversationSubscriptions: ConversationSubscriptions | undefined;
  const unsubscribeCreationStatus = options.eventBus
    ? options.sessionMetadataService?.creations.subscribeChanges(
        (sessionId, creation) =>
          options.eventBus!.emit({
            type: "session-metadata-changed",
            sessionId,
            creation,
            ...options.sessionMetadataService!.identities.viewerFields(
              sessionId,
            ),
            timestamp: creation.updatedAt,
          }),
      )
    : undefined;
  const { rendezCompose, rendezDraftDelivery, rendezWatch } =
    createRendezServices(options, {
      draftStore,
      attachmentStagingService,
      getSupervisor: () => supervisor,
    });
  // Everything that may still read a session, in closing order. The session
  // readers run this between aborting reads and closing the cached readers.
  const closeReaderUsers = async (): Promise<void> => {
    await mediaGallery.close();
    providerObservations.dispose();
    await providerChildRelationships.close();
    authorizedRelationships.dispose();
    await harnessRelationships.close();
    await relationshipReconciliation;
    unsubscribeCreationStatus?.();
    hostAgentProcessService?.close();
    externalTracker?.dispose();
    await options.peerAccess?.close();
    apiCommands?.close();
    await scheduleRuntime?.waitForClose();
    await apiCommands?.idle();
    apiReceipts?.close();
    await supervisor.stopBackgroundTasks();
    await agentAuthRouter.close();
    await rendezCompose?.close();
    await rendezDraftDelivery?.close();
    await rendezWatch?.close();
    await projectApps.close();
    await projectAppStore.close();
    await templateCreations.close();
    await legacyRetirement;
    conversationSubscriptions?.close();
    focusedSessionWatchManager.dispose();
    await issueAssociations?.close();
    await speechVocabulary.close();
    if (draftCleanup) clearInterval(draftCleanup);
    draftStore?.close();
    await retainedCollections?.dispose();
    await claudeTranscripts.close();
    if (ownsDiscoverySqlite) discoverySqlite.close();
    await projectQueueScheduler?.dispose();
    artifactPreviews.close();
    await artifactServer.close();
    await projectFileCompletion.dispose();
    await bangCommandService?.dispose();
    await scanner.dispose();
    await settleGitAuthorPaletteRefreshes();
  };

  const readCatalogRows = async () =>
    (await retainedCollections?.read())?.rows ?? [];
  const {
    readerFactory,
    codexReaderFactory,
    grokReaderFactory,
    piReaderFactory,
    disposeSessionReaders,
    sessionReadersDisposed,
  } = createSessionReaders(options, {
    sessionReadLifetime,
    closeReaderUsers,
    effectiveDataDir,
    codexSessionsDir,
    grokSessionsDir,
    piSessionsDir,
    claudeTranscripts,
    getCodexDiscoveryIndex,
    claudeSandboxSessionDirs,
    readCatalogRows,
  });
  const { getSessionSummary, getSessionListSummary } =
    createSessionSummaryReads(options, {
      sessionReadLifetime,
      sessionReadersDisposed,
      scanner,
      codexSessionsDir,
      grokSessionsDir,
      piSessionsDir,
      readerFactory,
      codexReaderFactory,
      grokReaderFactory,
      piReaderFactory,
      projectDisplayName: (projectPath) => projectDisplayName(projectPath),
    });
  const browserDebugService = new BrowserDebugService(
    Date.now,
    undefined,
    createBrowserDebugCallerToken(process.env.YEP_PROVIDER_RUNTIME_TOKEN),
  );
  const sessionWakeService = createSessionWakeService(options, {
    scanner,
    getSupervisor: () => supervisor,
  });
  const sessionProviderResolutionDeps = () => ({
    signal: sessionReadLifetime.signal,
    identities: options.sessionMetadataService?.identities,
    readerFactory,
    codexSessionsDir,
    codexReaderFactory,
    codexSummaryParserWorkerMode: options.codexSummaryParserWorkerMode,
    grokSessionsDir,
    grokReaderFactory,
    piSessionsDir,
    piReaderFactory,
    claudeSummaryParserWorkerMode: options.claudeSummaryParserWorkerMode,
  });

  let pushNotifier: PushNotifier | undefined;
  let inactivityPushNotifier: InactivityPushNotifier | undefined;
  const stopNotifications = () => {
    pushNotifier?.dispose();
    inactivityPushNotifier?.dispose();
    safeRestartService?.dispose();
    // Fence automation before provider shutdown; reader disposal joins work
    // already admitted before closing its metadata/catalog dependencies.
    void supervisor.stopBackgroundTasks();
  };

  const clearloopService = options.sessionMetadataService
    ? new ClearloopService({
        getSupervisor: () => supervisor,
        sessionMetadataService: options.sessionMetadataService,
        eventBus: options.eventBus,
        getInactivitySeconds: () =>
          clampClearloopInactivitySeconds(
            options.serverSettingsService?.getSetting(
              "clearloopInactivitySeconds",
            ),
          ) ?? DEFAULT_CLEARLOOP_INACTIVITY_SECONDS,
        // The scheduler is constructed below; a loop reads this only once a
        // user has started one, long after startup.
        getProjectIdleStatus:
          options.eventBus && options.projectQueueService
            ? (projectId) =>
                projectQueueScheduler?.getProjectWorkStatusYieldingToQueue(
                  projectId,
                ) ??
                Promise.resolve({
                  idle: false,
                  blockers: ["project-scheduler-unavailable"],
                })
            : undefined,
      })
    : undefined;
  // Close out loops a previous server process left running.
  void clearloopService?.reconcileAfterRestart();
  const getClearloopBadge: ClearloopBadgeResolver | undefined = clearloopService
    ? (sessionId) => clearloopService.getBadge(sessionId)
    : undefined;

  // Every surface names a project the same way (topics/project-names.md).
  const projectMetadataForNames = options.projectMetadataService;
  const projectDisplayName: ProjectDisplayNameResolver = projectMetadataForNames
    ? (projectPath) =>
        projectMetadataForNames.getProjectDisplayName(projectPath)
    : getProjectName;

  const agentAuthRouter = mountAgentAuthRouterRoutes(
    app,
    effectiveDataDir,
    options.sessionMetadataService,
    readClaudeAiLogin,
    () => supervisor,
  );

  const readAgentApi: ApiReadPort = serverAgentApiAdmission(
    async (operation, caller, input) => {
      if (
        !agentApiController ||
        options.serverSettingsService?.getSetting("agentApiEnabled") !== true
      )
        throw new CoreApiError(
          "controller_unavailable",
          "Agent API catalog access is unavailable",
          503,
        );
      return agentApiController.read(operation, caller, input);
    },
  );
  const projectBosses = options.sessionMetadataService
    ? createProjectBossService({
        metadata: options.sessionMetadataService,
        settings: options.serverSettingsService,
        eventBus: options.eventBus,
        supervisor: () => supervisor,
        core: () => localAgentApi.localCore,
        conversationFiles: () => conversationFiles,
        relationships: providerChildRelationships,
        projectPath: async (id) => (await scanner.getProject(id))?.path,
        projectName: (id) => projectDisplayName(decodeProjectId(id)),
      })
    : undefined;
  if (projectBosses) app.route("/api", createProjectBossRoutes(projectBosses));

  supervisor = createAppSupervisor(options, {
    getSupervisor: () => supervisor,
    sessionInput: projectBosses,
    attachmentStagingService,
    projectStoragePolicy,
    agentAuthRouter,
    projectDisplayName,
    toolResultMediaStore,
    harnessRelationships,
    effectiveDataDir,
    agentServerTokens,
    publicServerId,
    readAgentApi,
    artifactServer,
    browserDebugService,
    sessionWakeService,
    getSessionSummary,
    getSessionListSummary,
    sessionReadLifetime,
    scanner,
    readerFactory,
    codexScanner,
    codexSessionsDir,
    codexReaderFactory,
    grokSessionsDir,
    grokReaderFactory,
    piSessionsDir,
    piReaderFactory,
    sessionProviderResolutionDeps,
  });
  options.serverSettingsService?.onSettingsChanged((settings, previous) => {
    if (
      (previous.agentApiEnabled && !settings.agentApiEnabled) ||
      (previous.agentApiManagementEnabled &&
        !settings.agentApiManagementEnabled)
    )
      void supervisor
        .revokeAgentApiAccess(publicServerId)
        .catch((error) =>
          getLogger().error({ error }, "Agent API revocation failed"),
        );
    if (settings.instructionRestoration !== previous.instructionRestoration)
      void supervisor.refreshInstructionRestoration();
  });
  if (options.serverSettingsService?.getSetting("agentApiEnabled") !== true)
    void supervisor
      .revokeAgentApiAccess(publicServerId)
      .catch((error) =>
        getLogger().error({ error }, "Agent API startup revocation failed"),
      );
  if (sessionWakeService) {
    app.use("/session-wake/*", hostCheckMiddleware);
    app.route("/session-wake", createSessionWakeRoutes(sessionWakeService));
  }
  app.use("/browser-debug/*", hostCheckMiddleware);
  app.route(
    "/browser-debug/v1",
    createBrowserDebugAgentRoutes(browserDebugService),
  );

  // Create external session tracker if eventBus is available
  const externalTracker =
    options.eventBus && options.externalSessionsEnabled !== false
      ? new ExternalSessionTracker({
          eventBus: options.eventBus,
          supervisor,
          scanner,
          projectDisplayName,
          focusedChanges: focusedSessionWatchManager,
          resolveObservedSession: createObservedSessionResolver({
            sessionMetadataService: options.sessionMetadataService,
            scanner,
            readerFactory,
            codexSessionsDir,
            getCodexDiscoveryIndex,
          }),
          decayMs: 30000, // 30 seconds
          // Callback to get session summary for new external sessions
          // projectId is now UrlProjectId (base64url) - ExternalSessionTracker converts it
          getSessionSummary,
          getSessionListSummary,
        })
      : undefined;

  const projectQueueScheduler = createProjectQueueScheduler(options, {
    supervisor,
    attachmentStagingService,
    externalTracker,
    getActiveLimitedGrants,
    sessionAccessResolver,
  });

  options.queueRestartHandoff?.setProjectQueueDrain(() =>
    projectQueueScheduler?.dispose(),
  );

  const isManualReloadMode =
    process.env.NO_BACKEND_RELOAD === "true" ||
    process.env.NO_FRONTEND_RELOAD === "true";

  const safeRestartService = createSafeRestartService(options, {
    supervisor,
    isManualReloadMode,
  });

  ({ pushNotifier, inactivityPushNotifier } = startSessionNotifiers(options, {
    supervisor,
    externalTracker,
    projectDisplayName,
  }));

  mountServerAdministrationRoutes(app, options, {
    machineControlMounted,
    discoverySqlite,
    draftStore,
    rendezCompose,
    getIssueAssociationsAvailable: () => Boolean(issueAssociations),
    artifactServer,
    effectiveDataDir,
    supervisor,
    disposeSessionReaders,
  });

  const retainedQueryDeps = {
    signal: sessionReadLifetime.signal,
    sessionMetadataService: options.sessionMetadataService,
    supervisor,
    externalTracker,
    notificationService: options.notificationService,
    sessionAutoArchiveDays: options.sessionAutoArchiveDays,
    projectDisplayName,
    providerChildRelationships,
  };
  // Mount API routes
  app.route(
    "/api/browser-debug",
    createBrowserDebugClientRoutes(browserDebugService),
  );
  app.route("/api/provider-host", createProviderHostRoutes());
  app.route(
    "/api/projects",
    createProjectsRoutes({
      providerChildRelationships,
      readProjectCardGroups: (id) =>
        readProjectCardGroups(retainedCollections, retainedQueryDeps, id),
      signal: sessionReadLifetime.signal,
      scanner,
      projectAppStore,
      readerFactory,
      supervisor,
      externalTracker,
      notificationService: options.notificationService,
      sessionMetadataService: options.sessionMetadataService,
      projectMetadataService: options.projectMetadataService,
      limitedUsersService,
      eventBus: options.eventBus,
      projectQueueService: options.projectQueueService,
      sessionIndexService: options.sessionIndexService,
      codexScanner,
      codexSessionsDir,
      codexReaderFactory,
      grokSessionsDir,
      grokReaderFactory,
      piSessionsDir,
      piReaderFactory,
      sessionAutoArchiveDays: options.sessionAutoArchiveDays,
      storagePolicy: projectStoragePolicy,
    }),
  );
  if (options.projectQueueService) {
    app.route(
      "/api/project-queue",
      createGlobalProjectQueueRoutes({
        retainedCollections: {
          readPublishedProjectRows: (id) =>
            retainedCollections!.readPublishedProjectRows(id),
        },
        projectQueueService: options.projectQueueService,
        projectQueueScheduler,
        sessionMetadataService: options.sessionMetadataService,
        sessionQueuePersistenceService: options.sessionQueuePersistenceService,
      }),
    );
    app.route(
      "/api/projects",
      createProjectQueueRoutes({
        scanner,
        retainedCollections: {
          readPublishedProjectRows: (id) =>
            retainedCollections!.readPublishedProjectRows(id),
        },
        projectQueueService: options.projectQueueService,
        projectQueueScheduler,
        sessionMetadataService: options.sessionMetadataService,
        userUsageService: options.userUsageService,
      }),
    );
  }
  mountSessionControlRoutes(app, options, {
    scanner,
    supervisor,
    sessionReadLifetime,
    bangCommandService,
    getSessionListSummary,
    relationshipRead,
    providerChildRelationships,
    harnessRelationships,
    getActiveLimitedGrants,
    observeIssueWindow: (source, messages) =>
      issueAssociations?.indexer.observe(source, messages),
    readerFactory,
    codexReaderFactory,
    grokReaderFactory,
    piReaderFactory,
    externalTracker,
    projectQueueScheduler,
    codexScanner,
    codexSessionsDir,
    grokSessionsDir,
    piSessionsDir,
    toolResultMediaStore,
    clearloopService,
    localResourcePathPolicy,
  });
  const hostAgentProcessService = mountProcessRoutes(app, options, {
    providerChildRelationships,
    agentAuthRouter,
    supervisor,
    scanner,
    readerFactory,
    codexReaderFactory,
    grokReaderFactory,
    codexSessionsDir,
    grokSessionsDir,
    getClearloopBadge,
    readPublishedRows: () =>
      retainedCollections?.readPublishedRows() ?? Promise.resolve({ rows: [] }),
  });

  retainedCollections = new RetainedSessionCollections({
    dataDir: effectiveDataDir,
    database: discoverySqlite.getDatabase(),
    eventBus: options.eventBus,
    projectStores: nativeStores,
    nativeSessionId: catalogNativeSessionId(
      options.sessionMetadataService?.identities,
    ),
    shouldReadQuestions: (row) =>
      !(
        metadataForNativeCatalogRow(row, options.sessionMetadataService)
          ?.isArchived ??
        isSessionAutoArchived(
          row,
          getActiveSessionIndexOptions(options.sessionAutoArchiveDays)
            ?.activeAfterMs,
        )
      ),
    adapters: createCollectionCatalogAdapters({
      scanner,
      readerFactory,
      codexScanner,
      codexSessionsDir,
      codexReaderFactory,
      grokSessionsDir,
      grokReaderFactory,
      piSessionsDir,
      piReaderFactory,
      sessionIndexService: options.sessionIndexService,
      getCatalogFamilies,
      antigravitySessionsDir: options.antigravitySessionsDir,
    }),
  });
  const mediaGallery = createMediaGalleryRuntime({
    serverSettingsService: options.serverSettingsService,
    thumbnails: mediaThumbnails,
    database: discoverySqlite.getCacheDatabase(),
    catalog: retainedCollections,
    metadata: options.sessionMetadataService,
    supervisor,
    codexSessionsDir,
    scope: sessionPathScope,
    sessionAccess: sessionAccessResolver,
    scanner,
    media: toolResultMediaStore,
    storagePolicy: projectStoragePolicy,
    hiddenProjects: (username) => projectAppStore.hiddenProjectIds(username),
  });
  app.route("/api", mediaGallery.routes);
  providerObservations.attachRetainedCollections(retainedCollections);
  conversationSubscriptions = createCatalogConversationSubscriptions(options, {
    readerFactory,
    retainedCollections,
    sessionReadLifetime,
    supervisor,
    focusedSessionWatchManager,
  });
  if (draftStore)
    app.route(
      "/api/drafts",
      createDraftRoutes({
        store: draftStore,
        staging: attachmentStagingService,
        scanner,
        sessions: sessionAccessResolver,
      }),
    );
  if (rendezCompose)
    app.route("/api/rendez", createRendezComposeRoutes(rendezCompose, scanner));
  const issueAssociations = mountIssueAssociations(app, options, {
    issueDatabase: discoverySqlite.getDatabase(),
    retainedCollections,
    sessionReadLifetime,
    scanner,
    supervisor,
    effectiveDataDir,
    sessionProviderResolutionDeps,
  });
  const speechVocabulary = mountSpeechVocabulary(app, options, {
    retainedCollections,
    scanner,
    effectiveDataDir,
    sessionProviderResolutionDeps,
  });
  app.route(
    "/api/inbox",
    createInboxRoutes({
      ...retainedQueryDeps,
      retainedCollections,
      scanner,
      readerFactory,
      sessionIndexService: options.sessionIndexService,
      projectQueueService: options.projectQueueService,
      codexScanner,
      codexSessionsDir,
      codexReaderFactory,
      grokSessionsDir,
      grokReaderFactory,
      piSessionsDir,
      piReaderFactory,
      eventBus: options.eventBus,
    }),
  );
  const conversationFiles = new ConversationFiles({
    dataDir: effectiveDataDir,
    reader: createConversationRowReader({
      resolve: catalogConversationRows(options, {
        retainedCollections,
        sessionReadLifetime,
      }),
      readerFactory,
    }),
    senders: (id) =>
      new Map(
        deliveredUserTurns(options.sessionMetadataService?.getMetadata(id)).map(
          (turn) => [turn.messageId, turn.sourceSessionId],
        ),
      ),
  });
  const localAgentApi = createLocalAgentApi(options, {
    discoverySqlite,
    publicServerId,
    sessionRelationships,
    relationshipRead,
    agentAuthRouter,
    supervisor,
    scanner,
    retainedCollections,
    retainedQueryDeps,
    conversationSubscriptions,
    projectAppStore,
    projectStoragePolicy,
    effectiveDataDir,
    sessionReadLifetime,
    extraSources: {
      launchDefaults: apiLaunchDefaults({
        metadata: options.sessionMetadataService,
        settings: options.serverSettingsService,
        bosses: projectBosses,
      }),
      conversationFiles,
      ...(projectBosses && sessionBossSources(projectBosses)),
    },
  });
  const { scheduleRuntime } = localAgentApi;
  ({ apiReceipts, apiCommands, agentApiController } = localAgentApi);
  mountPeerRoutes(app, options, {
    publicServerId,
    supervisor,
    agentServerTokens,
  });
  app.route("/v0", createV0Routes(agentApiController));

  // Global sessions route (flat list of all sessions for navigation)
  app.route(
    "/api/sessions",
    createGlobalSessionsRoutes({
      ...retainedQueryDeps,
      retainedCollections,
      scanner,
      readerFactory,
      sessionIndexService: options.sessionIndexService,
      getClearloopBadge,
      codexScanner,
      codexSessionsDir,
      codexReaderFactory,
      grokSessionsDir,
      grokReaderFactory,
      piSessionsDir,
      piReaderFactory,
      eventBus: options.eventBus,
    }),
  );

  mountProjectWorkspaceRoutes(app, options, {
    scanner,
    supervisor,
    glossaryIndexService,
    projectStoragePolicy,
    localResourcePathPolicy,
    projectFileCompletion,
    effectiveDataDir,
  });

  mountSourceReviewRoutes(app, options, {
    scanner,
    supervisor,
    projectStoragePolicy,
    sessionReadLifetime,
  });

  // Recents routes (recently visited sessions)
  if (options.recentsService) {
    app.route(
      "/api/recents",
      createRecentsRoutes({
        ...retainedQueryDeps,
        recentsService: options.recentsService,
        retainedCollections,
        scanner,
        readerFactory,
        sessionIndexService: options.sessionIndexService,
        codexScanner,
        codexSessionsDir,
        codexReaderFactory,
        grokSessionsDir,
        grokReaderFactory,
        piSessionsDir,
        piReaderFactory,
      }),
    );
  }

  // Provider routes (multi-provider detection)
  app.route(
    "/api/providers",
    createProvidersRoutes({
      modelInfoService: options.modelInfoService,
      enabledProviders: options.enabledProviders,
      providers:
        options.provider === null
          ? []
          : options.provider
            ? [options.provider]
            : undefined,
      desktopRuntime: options.desktopRuntime,
    }),
  );

  mountSettingsRoutes(app, options, {
    mediaGallery,
    projectStoragePolicy,
    rendezWatch,
    projectQueueScheduler,
    supervisor,
  });

  // Codex CLI update checker
  const codexUpdateChecker = new CodexUpdateChecker({
    codexCliPath: options.codexCliPath,
  });
  app.route(
    "/api/codex/updates",
    createCodexUpdateRoutes({ codexUpdateChecker }),
  );
  if (
    options.serverSettingsService?.getSetting("codexUpdatePolicy") === "auto"
  ) {
    void (async () => {
      try {
        const status = await codexUpdateChecker.getStatus();
        if (status.updateAvailable && status.updateMethod !== "manual") {
          const result = await codexUpdateChecker.install();
          if (result.success) {
            console.log(
              `[codex-update] Auto-updated to ${result.status.installed ?? "?"}`,
            );
          } else if (result.retryable) {
            console.info(
              `[codex-update] Auto-update deferred: ${result.error ?? "provider active"}`,
            );
          } else {
            console.warn(
              `[codex-update] Auto-update failed: ${result.error ?? "unknown"}`,
            );
          }
        }
      } catch (err) {
        console.warn("[codex-update] Auto-update threw:", err);
      }
    })();
  }

  // Sharing routes (session snapshot sharing via Worker)
  if (options.sharingService) {
    app.route(
      "/api/sharing",
      createSharingRoutes({ sharingService: options.sharingService }),
    );
  }

  mountPublicShareRoutes(app, options, {
    scanner,
    projectDisplayName,
    effectiveDataDir,
    localResourcePathPolicy,
  });

  mountClientChannelRoutes(app, options, {
    scanner,
    supervisor,
    attachmentStagingService,
    rendezDraftDelivery,
    projectStoragePolicy,
    mediaThumbnails,
    safeRestartService,
    sessionReadLifetime,
    isManualReloadMode,
  });

  // Frontend proxy fallback: proxy all non-API requests to Vite dev server
  // This must be the last route to act as a catch-all
  if (options.frontendProxy) {
    const proxy = options.frontendProxy;
    app.all("*", (c) => {
      const { incoming, outgoing } = c.env;
      proxy.web(incoming, outgoing);
      return RESPONSE_ALREADY_SENT;
    });
  }

  return {
    app,
    conversationSubscriptions,
    safeRestartService,
    focusedSessionWatchManager,
    artifactServer,
    mediaThumbnails,
    supervisor,
    scanner,
    readerFactory,
    claudeTranscripts,
    sessionCatalog: retainedCollections,
    disposeSessionReaders,
    stopNotifications,
    glossaryIndexService,
    externalTracker,
    resolveAbsoluteFilePaths: localResourcePathPolicy.findAllowedFilePaths,
    ...identityAccess,
  };
}

// Default app for backwards compatibility (health check only)
// Full API requires createApp() with SDK injection
export const app = new Hono();
app.route("/health", health);
