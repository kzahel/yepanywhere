import { antigravitySessionsDir } from "./sdk/providers/antigravity-runtime.js";
import { localPeerHost } from "./peer-api/connection-contracts.js";
import { PeerAccessManager } from "./peer-api/manager.js";
import { readServerIdentity } from "./core-api/server-identity.js";
import { revokeHostedPeerAgentApiAccess } from "./sdk/providers/provider-runtime-host.js";
import "./startupEnv.js";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { upgradeWebSocket } from "@hono/node-server";
import { idleReapHoursToMs } from "@yep-anywhere/shared";
import { createApp } from "./app.js";
import { reattachProviderRuntimes } from "./server-provider-reattach.js";
import {
  shutdownProviderSessions,
  shutdownOwnedGateway,
} from "./server-provider-shutdown.js";
import {
  beginServerShutdown,
  setServerRestartHandler,
  drainServerRequests,
  completeQueueRecovery,
  finishServerRestart,
} from "./server-restart-control.js";
import type { QueueRestartHandoff } from "./services/QueueRestartHandoff.js";
import { restoreRestartQueues } from "./services/restoreRestartQueues.js";
import { effectiveGlobalInstructions } from "./sessions/derived-launch-sources.js";
import {
  closeCodexCorrelationDebugLogger,
  initCodexCorrelationDebugLogger,
} from "./codex/correlationDebugLogger.js";
import { loadConfig } from "./config.js";
import {
  connectDevWrapperControl,
  registerDevWrapperBackend,
} from "./dev-wrapper-client.js";
import type { DeviceBridgeService } from "./device/DeviceBridgeService.js";
import { createDeviceBridgeIfAvailable } from "./device/device-bridge-startup.js";
import { DESKTOP_BOOTSTRAP_PROTOCOL_VERSION } from "./desktop/DesktopBootstrapService.js";
import { readDesktopBootstrapServiceFromStdin } from "./desktop/startup.js";
import { createFrontendProxy } from "./frontend/index.js";
import { ensureSelfSignedCertificate } from "./https/self-signed.js";
import {
  getLogger,
  flushLogger,
  initLogger,
  interceptConsole,
  startResourceSampling,
} from "./logging/index.js";
import { createDebugSessionSource } from "./maintenance/debug-session-source.js";
import { createMaintenanceDiagnostics } from "./maintenance/diagnostics.js";
import {
  setDebugContext,
  startMaintenanceServer,
} from "./maintenance/index.js";
import { updateAllowedHosts } from "./middleware/allowed-hosts.js";
import { initFileAccess, updateFileAccess } from "./middleware/file-access.js";
import { ProjectGlossarySubscriptionManager } from "./projects/projectGlossarySubscriptionManager.js";
import { ProjectWorktreeSubscriptionManager } from "./projects/projectWorktreeSubscriptionManager.js";
import { OPENCODE_DB_PATH } from "./sessions/opencode-reader.js";
import { antigravitySessionWatcherSpec } from "./sessions/antigravity-summaries.js";
import { openCodeRelationshipWatcherSpec } from "./sessions/opencode-child-source.js";
import { getOrCreateVapidKeys } from "./push/index.js";
import { createSpeechRoutes } from "./routes/speech.js";
import { createUploadRoutes } from "./routes/upload.js";
import { createWsRelayRoutes } from "./routes/ws-relay.js";
import { RelayConnectionRegistry } from "./routes/relay-connection-registry.js";
import { createAcceptRelayConnection } from "./routes/ws-relay.js";
import { warnIfCodexVersionMismatch } from "./codex-version-advisory.js";
import { initMessageLogger } from "./sdk/messageLogger.js";
import { MockServerClaudeProvider } from "./sdk/mock.js";
import {
  closeProviderRuntimeHostRegistration,
  ensureProviderRuntimeHost,
} from "./sdk/providers/provider-runtime-host.js";
import { isProviderHostDegraded } from "./sdk/providers/provider-host-status.js";
import { configureAuthAudit } from "./security/authAuditLog.js";
import { openServerInBrowser } from "./server-browser-launch.js";
import {
  mountFrontend,
  mountStableFrontend,
} from "./server-frontend-routes.js";
import { announceLocalhostListening } from "./server-instance-record.js";
import { applySavedProviderSettings } from "./server-provider-settings.js";
import {
  createRelayConnectionSync,
  type SyncRelayConnection,
} from "./server-relay-connection.js";
import { createServerServices } from "./server-services.js";
import { logStartupConfig, reportClaudeCli } from "./server-startup-log.js";
import { createStartupTiming } from "./server-startup-timing.js";
import { reportUnhandledRejection } from "./server-unhandled-rejection.js";
import {
  type HostAwakeService,
  type SecurityClientService,
  loadOrCreateSessionWakeSecret,
} from "./services/index.js";
import { providerInstallationCoordinator } from "./services/ProviderInstallationCoordinator.js";
import type { NativePushService } from "./push/NativePushService.js";
import {
  createSpeechBackendInitializer,
  prepareSpeechBackends,
} from "./services/voice/speech-startup.js";
import { observeCodexRolloutTree } from "./sessions/codex-shared-scan-cache.js";
import { codexSessionWatcherSpec } from "./sessions/codex-thread-index.js";
import {
  formatListenerAddress,
  type NetworkListenerControl,
  NetworkListeners,
} from "./network/listeners.js";
import { createServerListenerFactory } from "./network/server-listener.js";
import { readPerfPersistedAugmentDelayMs } from "./perf-persisted-augment-delay.js";
import { providerCatalogFamily } from "./sessions/provider-catalog-family.js";
import { standaloneSessionWatcherSpecs } from "./watcher/provider-observation-wiring.js";
import { UploadManager } from "./uploads/manager.js";
import {
  EventBus,
  ProviderSessionWatcherRegistry,
  SourceWatcher,
} from "./watcher/index.js";

// Allow many concurrent Claude sessions without listener warnings.
// Each SDK session registers an exit handler; default limit is 10.
process.setMaxListeners(50);

// Prevent unhandled promise rejections from crashing the server.
// The Claude Agent SDK can throw "ProcessTransport is not ready for writing"
// from its internal streamInput() in a detached async context when a CLI
// process dies. This isn't catchable from our ProviderMessageStream.run() loop.
process.on("unhandledRejection", reportUnhandledRejection);

const desktopBootstrapService = await readDesktopBootstrapServiceFromStdin();
const config = loadConfig();

const ATTACHMENT_STAGING_CLEANUP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const PROVIDER_WATCH_ACTIVATION_DELAY_MS = 1_000;
const PROVIDER_WATCH_ACTIVATION_YIELD_MS = 100;

// Track services for graceful shutdown (set after createApp)
let supervisorForShutdown:
  | Awaited<ReturnType<typeof createApp>>["supervisor"]
  | null = null;
let disposeAppForShutdown:
  | Awaited<ReturnType<typeof createApp>>["disposeSessionReaders"]
  | null = null;
let stopNotificationsForShutdown: (() => void) | null = null;
let deviceBridgeForShutdown: DeviceBridgeService | null = null;
let projectGlossarySubscriptionsForShutdown: ProjectGlossarySubscriptionManager | null =
  null;
let projectWorktreeSubscriptionsForShutdown: ProjectWorktreeSubscriptionManager | null =
  null;
let hostAwakeForShutdown: HostAwakeService | null = null;
let securityClientForShutdown: SecurityClientService | null = null;
let nativePushForShutdown: NativePushService | null = null;
let providerSessionWatchersForShutdown: ProviderSessionWatcherRegistry | null =
  null;
let attachmentStagingCleanupTimer: ReturnType<typeof setInterval> | null = null;
let sourceWatcherForShutdown: SourceWatcher | undefined;
let stopResourceSampling: (() => Promise<void>) | null = null;
let isShuttingDown = false;
let queueRestartForShutdown: QueueRestartHandoff | undefined;
let closeDevWrapperControl: (() => void) | undefined;

/**
 * Graceful shutdown handler.
 * Aborts all running provider processes before exiting to prevent orphans.
 * SIGHUP is the wrapper-owned Hono replacement path: reload-safe provider
 * clients release their socket claim while their wrapper-lifetime host keeps
 * the runtime alive for the next generation.
 */
async function gracefulShutdown(signal: string, source = signal) {
  if (isShuttingDown) {
    console.log(`[Shutdown] Already shutting down, ignoring ${signal}`);
    return;
  }
  isShuttingDown = true;
  beginServerShutdown();
  let shutdownVerified = await drainServerRequests();
  // Shutdown is intentional on every platform, whether providers are aborted
  // locally or detached to the Linux host. Cleanup is not new task activity.
  stopNotificationsForShutdown?.();
  sourceWatcherForShutdown?.stop();

  console.log(`[Shutdown] Received ${source}, cleaning up...`);

  // An admitted provider package mutation (npm install -g) must not be
  // interrupted mid-replacement: hold reload/shutdown on a bounded drain.
  // If the deadline passes, exit with an explicit recovery diagnostic —
  // the abandoned writer lease is removed by owner-identity stale cleanup
  // once this PID is gone, so the next server can update again.
  const updateDrainMs = signal === "SIGHUP" ? 30_000 : 10_000;
  try {
    const pendingUpdates =
      await providerInstallationCoordinator.waitForLocalUpdates(updateDrainMs);
    if (pendingUpdates.length > 0) {
      shutdownVerified = false;
      console.warn(
        `[Shutdown] Provider installation update for ${pendingUpdates.join(", ")} ` +
          `still running after ${updateDrainMs}ms; exiting anyway — stale-writer ` +
          "owner verification recovers the lease on the next start",
      );
    }
  } catch (error) {
    shutdownVerified = false;
    console.error(
      "[Shutdown] Error draining provider installation updates:",
      error,
    );
  }

  if (attachmentStagingCleanupTimer) {
    clearInterval(attachmentStagingCleanupTimer);
    attachmentStagingCleanupTimer = null;
  }

  if (stopResourceSampling) {
    await stopResourceSampling();
    stopResourceSampling = null;
  }

  if (hostAwakeForShutdown) {
    try {
      await hostAwakeForShutdown.shutdown();
      console.log("[Shutdown] Host-awake assertion released");
    } catch (error) {
      shutdownVerified = false;
      console.error("[Shutdown] Error releasing host-awake assertion:", error);
    }
  }

  if (securityClientForShutdown) {
    try {
      nativePushForShutdown?.shutdown();
      await securityClientForShutdown.shutdown();
      console.log("[Shutdown] Security-client audit state flushed");
    } catch (error) {
      shutdownVerified = false;
      console.error("[Shutdown] Error flushing security-client audit:", error);
    }
  }

  if (disposeAppForShutdown) {
    try {
      await disposeAppForShutdown();
      console.log("[Shutdown] Session readers disposed");
    } catch (error) {
      shutdownVerified = false;
      console.error("[Shutdown] Error disposing session readers:", error);
    }
  }

  shutdownVerified =
    (await shutdownProviderSessions(
      signal,
      supervisorForShutdown,
      queueRestartForShutdown,
    )) && shutdownVerified;

  shutdownVerified = (await shutdownOwnedGateway(signal)) && shutdownVerified;

  closeProviderRuntimeHostRegistration();

  projectGlossarySubscriptionsForShutdown?.dispose();
  projectGlossarySubscriptionsForShutdown = null;
  projectWorktreeSubscriptionsForShutdown?.dispose();
  projectWorktreeSubscriptionsForShutdown = null;
  providerSessionWatchersForShutdown?.stop();
  providerSessionWatchersForShutdown = null;

  // Shut down device bridge sidecar
  if (deviceBridgeForShutdown) {
    try {
      await deviceBridgeForShutdown.shutdown();
      console.log("[Shutdown] Device bridge shut down");
    } catch (error) {
      shutdownVerified = false;
      console.error("[Shutdown] Error shutting down emulator bridge:", error);
    }
  }

  // Let a credential save already in progress finish before exiting. An exit
  // during an in-place save once left auth.json empty, and the next start came
  // up with no password (topics/security.md). This waits only: shutdown
  // itself writes no credential file.
  const credentialStores = [
    ["auth", authService],
    ["limited users", limitedUsersService],
    ["remote access", remoteAccessService],
    ["remote sessions", remoteSessionService],
  ] as const;
  for (const [name, store] of credentialStores) {
    try {
      await store.waitForPendingWrites();
    } catch (error) {
      shutdownVerified = false;
      console.error(`[Shutdown] Error waiting on ${name} state:`, error);
    }
  }
  console.log("[Shutdown] Credential saves settled");

  closeCodexCorrelationDebugLogger();
  closeDevWrapperControl?.();
  console.log("[Shutdown] Cleanup complete, exiting");
  if (shutdownVerified) queueRestartForShutdown?.commit();
  await flushLogger();
  process.exit(0);
}

setServerRestartHandler((kind) => {
  void gracefulShutdown(kind, kind === "SIGHUP" ? "safe reload" : kind);
});

// Register shutdown handlers early
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
if (process.platform !== "win32") {
  process.on("SIGHUP", () => {
    void gracefulShutdown("SIGHUP");
  });
}

// Initialize logging early to capture all output
initLogger({
  logDir: config.logDir,
  logFile: config.logFile,
  consoleLevel: config.logLevel,
  fileLevel: config.logFileLevel,
  logToFile: config.logToFile,
  prettyPrint: config.logPretty,
});
interceptConsole();

// Initialize SDK message logger (if LOG_SDK_MESSAGES=true)
initMessageLogger();
initCodexCorrelationDebugLogger();

// Log configuration for discoverability
console.log(`[Config] Data dir: ${config.dataDir}`);
configureAuthAudit(config.dataDir);
logStartupConfig(config);

reportClaudeCli();

await warnIfCodexVersionMismatch(config);

const mockProvider = config.useMockSdk
  ? new MockServerClaudeProvider()
  : undefined;

// Create the event bus and the eligibility-gated provider watcher owner.
const eventBus = new EventBus();
const openCodeRelationshipWatcher =
  openCodeRelationshipWatcherSpec(OPENCODE_DB_PATH);
const providerSessionWatchers = new ProviderSessionWatcherRegistry({
  eventBus,
  activationDelayMs: PROVIDER_WATCH_ACTIVATION_DELAY_MS,
  activationYieldMs: PROVIDER_WATCH_ACTIVATION_YIELD_MS,
  specs: [
    antigravitySessionWatcherSpec(antigravitySessionsDir(), config.dataDir),
    {
      family: "claude",
      watchDir: config.claudeSessionsDir,
      provider: "claude",
      debounceMs: 200,
    },
    codexSessionWatcherSpec(
      config.codexSessionsDir,
      config.codexWatchPeriodicRescanMs,
    ),
    {
      family: "pi",
      watchDir: config.piSessionsDir,
      provider: "pi",
      debounceMs: 200,
    },
    ...standaloneSessionWatcherSpecs,
    ...(openCodeRelationshipWatcher ? [openCodeRelationshipWatcher] : []),
  ],
});
providerSessionWatchersForShutdown = providerSessionWatchers;
// While the Codex watcher observes the sessions tree, cached enumerations stay
// current between its reports instead of re-walking cold history on a timer.
observeCodexRolloutTree({
  sessionsDir: config.codexSessionsDir,
  eventBus,
  epoch: () => providerSessionWatchers.getObservationEpoch("codex"),
});

sourceWatcherForShutdown = await SourceWatcher.startManual({ eventBus });

const {
  discoverySqlite,
  notificationService,
  sessionMetadataService,
  projectMetadataService,
  projectQueueService,
  sessionQueuePersistenceService,
  queueRestartHandoff,
  queueRestartRecord,
  sessionDiscoveryIndexRegistry,
  sessionIndexService,
  pushService,
  browserProfileService,
  recentsService,
  authService,
  limitedUsersService,
  userUsageService,
  remoteAccessService,
  remoteSessionService,
  installService,
  relayClientService,
  relaySpeechClientService,
  networkBindingService,
  connectedBrowsersService,
  securityClientService,
  nativePushService,
  serverSettingsService,
  projectStoragePolicy,
  hostAwakeService,
  browserSettingsBackupService,
  limitedUserBrowserDefaultsService,
  sharingService,
  publicShareService,
  modelInfoService,
  attachmentStagingService,
  dirtyFileEditorService,
} = await createServerServices(config, eventBus);
nativePushForShutdown = nativePushService;
hostAwakeForShutdown = hostAwakeService;

function startAttachmentStagingCleanup(): void {
  if (attachmentStagingCleanupTimer) return;
  attachmentStagingCleanupTimer = setInterval(() => {
    attachmentStagingService.cleanupStaleDraftAttachments().catch((error) => {
      console.error("[AttachmentStagingService] TTL cleanup failed:", error);
    });
  }, ATTACHMENT_STAGING_CLEANUP_INTERVAL_MS);
  attachmentStagingCleanupTimer.unref?.();
}

async function startServer() {
  const { startupStart, markStartup, logStartupSummary } =
    createStartupTiming();

  markStartup("startup began");

  // Sampling starts before the slow initialization below so a server that is
  // already struggling at startup leaves the same evidence as one that
  // degrades hours later.
  stopResourceSampling = startResourceSampling({ dataDir: config.dataDir });

  let tlsOptions: { key: Buffer; cert: Buffer } | undefined;
  if (config.httpsSelfSigned) {
    const certResult = ensureSelfSignedCertificate({
      dataDir: config.dataDir,
      host: config.host,
    });
    tlsOptions = {
      key: certResult.key,
      cert: certResult.cert,
    };
    console.log(
      `[HTTPS] ${certResult.generated ? "Generated" : "Using existing"} self-signed certificate at ${certResult.certPath}`,
    );
  }
  const serverProtocol = tlsOptions ? "https" : "http";
  const sessionWakeSecret = await loadOrCreateSessionWakeSecret(config.dataDir);

  // Initialize services (loads state from disk)
  // InstallService first since it generates the installation ID used by other services
  await installService.initialize();
  markStartup("installService initialized");
  await notificationService.initialize();
  markStartup("notificationService initialized");
  await sessionMetadataService.initialize();
  // Before any new admission: only surviving owner proof can confirm input
  // accepted under the previous controller. No prompt payloads are loaded here.
  sessionMetadataService.creations.recoverOwnerLoss();
  markStartup("sessionMetadataService initialized");
  const migratedCatalogFamilies = installService.needsCatalogMetadataMigration()
    ? await installService.completeCatalogMetadataMigration(
        sessionMetadataService.getRecordedProviders(),
      )
    : [];
  getLogger().info(
    {
      event: "provider_session_watcher_state_loaded",
      catalogFamilies: installService.getCatalogFamilies(),
      migratedCatalogFamilies,
      ...providerSessionWatchers.getMetrics(),
    },
    "FILE_WATCHER: eligible provider watcher state loaded",
  );
  markStartup("eligible provider watcher state loaded");
  await projectMetadataService.initialize();
  markStartup("projectMetadataService initialized");
  await projectQueueService.initialize();
  markStartup("projectQueueService initialized");
  await sessionQueuePersistenceService.initialize();
  markStartup("sessionQueuePersistenceService initialized");
  await dirtyFileEditorService.initialize();
  markStartup("dirtyFileEditorService initialized");
  await attachmentStagingService.initialize();
  startAttachmentStagingCleanup();
  markStartup("attachmentStagingService initialized");
  await sessionIndexService.initialize();
  markStartup("sessionIndexService initialized");
  await pushService.initialize();
  markStartup("pushService initialized");
  await browserProfileService.initialize();
  markStartup("browserProfileService initialized");
  await recentsService.initialize();
  markStartup("recentsService initialized");
  await authService.initialize();
  markStartup("authService initialized");
  await limitedUsersService.initialize();
  markStartup("limitedUsersService initialized");
  await remoteAccessService.initialize();
  markStartup("remoteAccessService initialized");
  await modelInfoService.initialize();
  markStartup("modelInfoService initialized");
  await serverSettingsService.initialize();
  markStartup("serverSettingsService initialized");
  if (await registerDevWrapperBackend()) {
    console.log("[DevWrapper] Registered backend process");
    try {
      closeDevWrapperControl = await connectDevWrapperControl({
        onReload: () => finishServerRestart(0, "SIGHUP"),
        onShutdown: () => void gracefulShutdown("SIGTERM", "wrapper shutdown"),
      });
    } catch (error) {
      console.warn("[DevWrapper] Could not attach backend control:", error);
    }
  }
  if (await ensureProviderRuntimeHost()) {
    console.log("[ProviderRuntimeHost] Registered this server generation");
  } else if (isProviderHostDegraded()) {
    console.error(
      "[ProviderRuntimeHost] Server is running without the provider host; local sessions stay in-process",
    );
  }
  markStartup("Provider runtime host registration checked");
  await hostAwakeService.initialize({
    mode: serverSettingsService.getSetting("hostAwakeMode"),
    batteryFloorPercent: serverSettingsService.getSetting(
      "hostAwakeBatteryFloorPercent",
    ),
  });
  markStartup("hostAwakeService initialized");
  await browserSettingsBackupService.initialize();
  markStartup("browserSettingsBackupService initialized");
  await limitedUserBrowserDefaultsService.initialize();
  markStartup("limitedUserBrowserDefaultsService initialized");
  await sharingService.initialize();
  markStartup("sharingService initialized");
  // Loading persisted public shares is not required to bind the listening
  // socket or serve /health, but on a large data dir this file read parks the
  // event loop for several seconds (it queues behind the FileWatcher's initial
  // scan), which previously pushed onReady — and thus the health endpoint — out
  // to ~6s. Start it in the background instead so the socket binds immediately;
  // share routes default to EMPTY_STATE until it resolves (same tradeoff as the
  // deferred speech-backend init).
  void publicShareService
    .initialize(serverSettingsService.getSetting("publicSharesEnabled"))
    .then(() => {
      console.log(
        `[public-shares] Loaded (deferred) at +${Date.now() - startupStart}ms`,
      );
    })
    .catch((error) => {
      console.warn("[public-shares] Deferred initialization failed:", error);
    });
  markStartup("publicShareService initialization started (deferred)");
  await remoteSessionService.setDiskPersistenceEnabled(
    serverSettingsService.getSetting("persistRemoteSessionsToDisk"),
  );
  markStartup("remoteSessionService persistence setting applied");
  await remoteSessionService.initialize();
  markStartup("remoteSessionService initialized");
  if (
    serverSettingsService.getSetting("limitedUsersEnabled") === true ||
    limitedUsersService.hasUsers()
  ) {
    await remoteSessionService.purgeLegacySessions();
  }
  await securityClientService.initialize();
  securityClientForShutdown = securityClientService;
  markStartup("securityClientService initialized");
  await networkBindingService.initialize();
  markStartup("networkBindingService initialized");

  // Seed allowed hosts middleware from persisted settings
  updateAllowedHosts(serverSettingsService.getSetting("allowedHosts"));

  // Seed file-access policy (resolved deps + persisted settings)
  initFileAccess({
    uploadsDir: config.managedUploadsDir,
    homeDir: os.homedir(),
    tempPaths: config.fileAccessTempPaths,
    envPaths: config.fileAccessEnvPaths,
    appDataProjectsDir: path.join(config.dataDir, "projects"),
  });
  updateFileAccess(serverSettingsService.getSetting("fileAccess"));

  await applySavedProviderSettings({
    config,
    serverSettingsService,
    modelInfoService,
    sessionMetadataService,
  });

  // Log auth status
  if (config.authDisabled) {
    console.log("[Auth] Cookie auth disabled by --auth-disable flag");
  } else if (authService.isEnabled()) {
    console.log("[Auth] Cookie auth enabled (configured in settings)");
  } else {
    console.log("[Auth] Cookie auth not enabled (enable in Settings)");
  }

  // Load or auto-create VAPID keys for push notifications
  const vapidKeys = await getOrCreateVapidKeys();
  pushService.setVapidKeys(vapidKeys);
  console.log("[Push] VAPID keys loaded, push notifications enabled");

  // Determine if we're in production mode (no Vite dev server)
  const isProduction = process.env.NODE_ENV === "production";
  const isDev = !isProduction;

  // Frontend serving setup - create proxy before app so it can be passed in
  let frontendProxy: ReturnType<typeof createFrontendProxy> | undefined;

  if (config.serveFrontend && isDev) {
    // Development: proxy to Vite dev server
    frontendProxy = createFrontendProxy({ vitePort: config.vitePort });
    console.log(
      `[Frontend] Proxying to Vite at http://localhost:${config.vitePort}`,
    );
  }

  // Callback holder for relay config changes - will be set after app creation
  const relayConfigCallbackHolder: { callback?: SyncRelayConnection } = {};

  // Callback holder for network binding changes - will be set after servers are created
  const networkBindingCallbackHolder: {
    listeners?: NetworkListenerControl;
  } = {};

  // Determine effective port for server-info (CLI override or saved setting)
  const effectiveServerPort = networkBindingService.getLocalhostPort();
  const effectiveLocalhostUrl = `${serverProtocol}://127.0.0.1:${effectiveServerPort}`;
  console.log(`Server URL: ${effectiveLocalhostUrl}`);

  const deviceBridgeService = await createDeviceBridgeIfAvailable(
    config.dataDir,
  );

  const {
    speechBackendOptions,
    speechBackendRegistry,
    speechBackendInstallService,
    requestedSpeechBackends,
  } = await prepareSpeechBackends(config, serverSettingsService);

  const savedIdleReapHours = serverSettingsService.getSetting("idleReapHours");
  const idleTimeoutMs =
    savedIdleReapHours === undefined
      ? config.idleTimeoutMs
      : idleReapHoursToMs(savedIdleReapHours);

  const publicServerId = readServerIdentity(discoverySqlite.getDatabase());
  const peerAccess = new PeerAccessManager(
    publicServerId,
    config.dataDir,
    (error) => console.error("[Peers] Lease retirement failed:", error),
    {
      runtimeControl: {
        envOverride:
          process.env.YEP_PEER_API_ENABLED === undefined
            ? undefined
            : config.peerApiEnabled,
      },
      identity: () =>
        localPeerHost(
          publicServerId,
          serverSettingsService.getSetting("hostIdentity")?.icon,
        ),
    },
  );
  const { retiredGrantId } = await peerAccess.initialize();
  if (retiredGrantId)
    await revokeHostedPeerAgentApiAccess(publicServerId, retiredGrantId);

  const {
    app,
    supervisor,
    scanner,
    readerFactory,
    claudeTranscripts,
    sessionCatalog,
    disposeSessionReaders,
    stopNotifications,
    glossaryIndexService,
    externalTracker,
    resolveAbsoluteFilePaths,
    limitedUsers: limitedUsersSrpLookup,
    authorizeSubscription,
    activityEventForIdentity,
    artifactServer,
    mediaThumbnails,
    focusedSessionWatchManager,
    safeRestartService,
  } = createApp({
    peerAccess,
    externalSessionsEnabled: config.externalSessionsEnabled,
    getCatalogFamilies: () => installService.getCatalogFamilies(),
    artifacts: config.artifacts,
    provider: mockProvider,
    projectsDir: config.claudeProjectsDir,
    idleTimeoutMs,
    persistedAugmentDelayMs: readPerfPersistedAugmentDelayMs(),
    defaultPermissionMode: config.defaultPermissionMode,
    eventBus,
    ...providerSessionWatchers.sourceObservationCallbacks(
      installService.getCatalogFamilies(),
    ),
    notificationService,
    sessionMetadataService,
    onSuccessfulProviderSession: async (_sessionId, provider) => {
      await installService.recordSuccessfulProviders([provider]);
      providerSessionWatchers.requestActivation([
        providerCatalogFamily(provider),
      ]);
    },
    projectMetadataService,
    projectQueueService,
    sessionQueuePersistenceService,
    queueRestartHandoff,
    dirtyFileEditorService,
    sessionIndexService,
    sessionDiscoveryIndexRegistry,
    projectScanCacheTtlMs: config.projectScanCacheTtlMs,
    sessionAutoArchiveDays: config.sessionAutoArchiveDays,
    maxWorkers: config.maxWorkers,
    idlePreemptThresholdMs: config.idlePreemptThresholdMs,
    pushService,
    recentsService,
    authService,
    limitedUsersService,
    userUsageService,
    authDisabled: config.authDisabled,
    desktopAuthToken: config.desktopAuthToken,
    desktopBootstrapService,
    desktopRuntime: config.desktopRuntime,
    discoverySqlite,
    remoteAccessService,
    remoteSessionService,
    securityClientService,
    nativePushService,
    relayClientService,
    relayConfigCallbackHolder,
    serverHost: "127.0.0.1", // Always report localhost as main binding
    serverPort: effectiveServerPort,
    installId: installService.getInstallId(),
    dataDir: config.dataDir,
    attachmentStagingService,
    networkBindingService,
    networkBindingCallbackHolder,
    connectedBrowsers: connectedBrowsersService,
    browserProfileService,
    browserSettingsBackupService,
    limitedUserBrowserDefaultsService,
    serverSettingsService,
    sessionWakeSecret,
    getSessionWakeBaseUrl: () =>
      config.sessionWakeBaseUrl ??
      (tlsOptions
        ? undefined
        : `http://127.0.0.1:${networkBindingService.getLocalhostPort()}/`),
    getBrowserDebugConnection: () => {
      if (config.sessionWakeBaseUrl) {
        return { baseUrl: config.sessionWakeBaseUrl };
      }
      return {
        baseUrl: `${serverProtocol}://127.0.0.1:${networkBindingService.getLocalhostPort()}/`,
        ...(tlsOptions
          ? { caCertificate: tlsOptions.cert.toString("utf8") }
          : {}),
      };
    },
    projectStoragePolicy,
    hostAwakeService,
    sharingService,
    publicShareService,
    deviceBridgeService,
    modelInfoService,
    enabledProviders: config.enabledProviders,
    claudeSummaryParserWorkerMode: config.claudeSummaryParserWorkerMode,
    codexSummaryParserWorkerMode: config.codexSummaryParserWorkerMode,
    codexCliPath: config.codexCliPath,
    codexPlanToolMode: config.codexPlanToolMode,
    codexCyberAccessProgram: config.codexCyberAccessProgram,
    voiceInputEnabled: config.voiceInputEnabled,
    speechBackendRegistry,
    envVoiceBackends: config.voiceBackends,
    speechBackendInstallService,
    xaiSttApiKey: config.xaiSttApiKey,
    shareXaiSttApiKeyWithClients: config.shareXaiSttApiKeyWithClients,
    allowedImagePaths: config.allowedImagePaths,
  });
  markStartup("app created");
  stopNotificationsForShutdown = stopNotifications;
  await artifactServer.configure(artifactServer.config);
  disposeAppForShutdown = disposeSessionReaders;

  const projectGlossarySubscriptionManager =
    new ProjectGlossarySubscriptionManager({
      scanner,
      glossaryIndexService,
    });
  projectGlossarySubscriptionsForShutdown = projectGlossarySubscriptionManager;
  const projectWorktreeSubscriptionManager =
    new ProjectWorktreeSubscriptionManager({
      scanner,
      enabled: serverSettingsService.getSetting(
        "liveWorktreeMonitoringEnabled",
      ),
    });
  serverSettingsService.onSettingsChanged((settings, previousSettings) => {
    if (
      settings.liveWorktreeMonitoringEnabled ===
      previousSettings.liveWorktreeMonitoringEnabled
    ) {
      return;
    }
    projectWorktreeSubscriptionManager.setEnabled(
      settings.liveWorktreeMonitoringEnabled,
    );
    // Unset during startup, which connects with the new setting itself.
    void relayConfigCallbackHolder.callback?.().catch((error) => {
      console.error(
        "[Relay] Failed to refresh live worktree capability advertisement:",
        error,
      );
    });
  });
  projectWorktreeSubscriptionsForShutdown = projectWorktreeSubscriptionManager;

  supervisorForShutdown = supervisor;
  deviceBridgeForShutdown = deviceBridgeService ?? null;

  const reattached = await reattachProviderRuntimes(
    supervisor,
    sessionMetadataService,
    queueRestartHandoff,
    serverSettingsService,
  );
  markStartup("retained provider runtimes reattached");

  // Set up debug context for maintenance server
  setDebugContext({
    supervisor,
    claudeSessionsDir: config.claudeSessionsDir,
    getSessionSource: createDebugSessionSource({
      scanner,
      readerFactory,
      sessionMetadataService,
    }),
  });

  // Upload routes must be mounted before the frontend proxy catch-all.
  const uploadRoutes = createUploadRoutes({
    scanner,
    upgradeWebSocket,
    maxUploadSizeBytes: config.maxUploadSizeBytes,
    attachmentStagingService,
    storagePolicy: projectStoragePolicy,
    sessionMetadataService,
    thumbnails: mediaThumbnails,
  });
  app.route("/api", uploadRoutes);
  markStartup("upload routes mounted");

  app.route(
    "/api/speech",
    createSpeechRoutes({
      speechBackendRegistry,
      upgradeWebSocket,
      dataDir: config.dataDir,
      serverSettingsService,
      xaiSttApiKey: config.xaiSttApiKey,
      shareXaiSttApiKeyWithClients: config.shareXaiSttApiKeyWithClients,
      envVoiceBackends: config.voiceBackends,
      speechBackendInstallService,
      safeRestartService,
    }),
  );
  markStartup("speech routes mounted");

  // Clients make HTTP-like requests, subscriptions, and uploads over WebSocket.
  const baseUrl = `${serverProtocol}://${config.host}:${config.port}`;
  const wsRelayUploadManager = new UploadManager({
    maxUploadSizeBytes: config.maxUploadSizeBytes,
    storagePolicy: projectStoragePolicy,
  });
  const wsRelayHandler = createWsRelayRoutes({
    upgradeWebSocket,
    app,
    baseUrl,
    supervisor,
    eventBus,
    uploadManager: wsRelayUploadManager,
    attachmentStagingService,
    remoteAccessService,
    remoteSessionService,
    securityClientService,
    sessionQueuePersistenceService,
    connectedBrowsers: connectedBrowsersService,
    browserProfileService,
    focusedSessionWatchManager,
    projectGlossarySubscriptionManager,
    projectWorktreeSubscriptionManager,
    deviceBridgeService,
    speechBackendRegistry,
    dataDir: config.dataDir,
    serverSettingsService,
    resolveAbsoluteFilePaths,
    limitedUsers: limitedUsersSrpLookup,
    authorizeSubscription,
    activityEventForIdentity,
  });
  app.get("/api/ws", wsRelayHandler);

  // Create relay connection handler for connections from relay server (Phase 7)
  // This accepts WebSocket connections that have already been upgraded at the relay
  const relayConnections = new RelayConnectionRegistry();
  const acceptRelayConnection = createAcceptRelayConnection({
    relayConnections,
    app,
    baseUrl,
    supervisor,
    eventBus,
    uploadManager: wsRelayUploadManager,
    attachmentStagingService,
    remoteAccessService,
    remoteSessionService,
    securityClientService,
    sessionQueuePersistenceService,
    connectedBrowsers: connectedBrowsersService,
    browserProfileService,
    focusedSessionWatchManager,
    projectGlossarySubscriptionManager,
    projectWorktreeSubscriptionManager,
    deviceBridgeService,
    speechBackendRegistry,
    dataDir: config.dataDir,
    serverSettingsService,
    resolveAbsoluteFilePaths,
    limitedUsers: limitedUsersSrpLookup,
    authorizeSubscription,
    activityEventForIdentity,
  });
  markStartup("relay accept handler configured");

  // Start, restart or stop the relay clients to match the current config
  const updateRelayConnection = createRelayConnectionSync({
    remoteAccessService,
    relayClientService,
    relaySpeechClientService,
    relayConnections,
    installService,
    nativePushService,
    serverSettingsService,
    speechBackendRegistry,
    deviceBridgeService,
    getAcceptRelayConnection: () => acceptRelayConnection,
  });

  // Wire up the callback for relay config changes from API routes
  relayConfigCallbackHolder.callback = updateRelayConnection;

  const startSpeechBackendInitialization = createSpeechBackendInitializer({
    speechBackendOptions,
    speechBackendRegistry,
    requestedSpeechBackends,
    updateRelayConnection,
  });

  // Start relay connection on boot if configured
  await updateRelayConnection();
  markStartup("relay connection update completed");

  mountStableFrontend(app, config);
  markStartup("frontend routes configured");

  mountFrontend(app, config, frontendProxy, isProduction);

  // Determine effective port (CLI override or saved setting or default)
  const effectivePort = networkBindingService.getLocalhostPort();

  // The listening sockets. A change binds its new sockets before releasing
  // the old ones and never exits on failure (topics/connection-safe-settings.md).
  const networkListeners = new NetworkListeners({
    create: createServerListenerFactory({
      app,
      artifactServer,
      peerAccess,
      frontendProxy,
      tlsOptions,
      serverProtocol,
    }),
    onBound: (address) => {
      console.log(
        `Server URL: ${serverProtocol}://${formatListenerAddress(address)}`,
      );
      console.log(
        `[NetworkBinding] Listening on ${formatListenerAddress(address)}`,
      );
    },
  });

  // The network socket to start with: --host, else saved settings (the
  // saved socket is ignored while --host overrides it). A missing saved port
  // follows the loopback port.
  const cliNetworkHost =
    config.cliHostOverride &&
    config.host !== "127.0.0.1" &&
    config.host !== "localhost"
      ? config.host
      : null;
  const networkConfig = networkBindingService.getNetworkConfig();
  const savedNetworkHost =
    networkConfig.enabled &&
    networkConfig.host &&
    !networkBindingService.isNetworkOverridden()
      ? networkConfig.host
      : null;
  const startupNetworkHost = cliNetworkHost ?? savedNetworkHost;
  const startupNetworkPort = cliNetworkHost ? null : networkConfig.port;

  const expectedServerUrl = `${serverProtocol}://127.0.0.1:${effectivePort}`;
  console.log(`[Server] Starting on ${expectedServerUrl}`);
  let desktopReadySent = false;
  // Readiness runs once the socket serving loopback listens; a wildcard
  // network socket on the loopback port is that socket, never replaced later.
  const startupReady = (info: { port: number }) => {
    markStartup("localhost server onReady");
    providerSessionWatchers.requestActivation(
      installService.getCatalogFamilies(),
      "listener-ready",
    );
    announceLocalhostListening(info.port, config.dataDir, serverProtocol);
    // Write port to file if requested (for test harnesses)
    if (config.portFile) {
      fs.writeFileSync(config.portFile, String(info.port));
    }

    const serverUrl = `${serverProtocol}://127.0.0.1:${info.port}`;
    if (desktopBootstrapService && !desktopReadySent) {
      desktopReadySent = true;
      process.stdout.write(
        `YEP_DESKTOP_READY ${JSON.stringify({
          protocol: DESKTOP_BOOTSTRAP_PROTOCOL_VERSION,
          port: info.port,
        })}\n`,
      );
    }
    console.log(`Server URL: ${serverUrl}`);
    console.log(`Server running at ${serverUrl}`);
    console.log(`Projects dir: ${config.claudeProjectsDir}`);
    console.log(`Permission mode: ${config.defaultPermissionMode}`);
    startSpeechBackendInitialization();

    if (config.openBrowser) {
      openServerInBrowser(serverUrl);
    }

    // Notify all connected clients that the backend has restarted
    // This allows other tabs to clear their "reload needed" banner
    eventBus.emit({
      type: "backend-reloaded",
      timestamp: new Date().toISOString(),
    });
  };
  await networkListeners.start(
    effectivePort,
    startupReady,
    startupNetworkHost
      ? { host: startupNetworkHost, port: startupNetworkPort ?? effectivePort }
      : null,
  );

  if (startupNetworkHost && !networkListeners.current().network) {
    const { localhostPort } = networkListeners.current();
    const bound = await networkListeners.apply({
      localhostPort,
      network: {
        host: startupNetworkHost,
        port: startupNetworkPort ?? localhostPort,
      },
    });
    if (!bound.success)
      console.error(
        `[NetworkBinding] ${cliNetworkHost ? "--host" : "Saved network"} socket not bound: ${bound.error}`,
      );
    markStartup(
      cliNetworkHost
        ? "network socket bound from CLI override"
        : "network socket bound from settings",
    );
  }

  // Routes change the listeners only once startup has finished binding them.
  networkBindingCallbackHolder.listeners = networkListeners;

  // Start maintenance server on separate port (for out-of-band diagnostics)
  // This runs independently from the main server and can be used to debug
  // issues even when the main server is unresponsive
  // Port values: 0 = disabled, -1 = auto-assign, >0 = specific port
  if (config.maintenancePort !== 0) {
    startMaintenanceServer({
      port: config.maintenancePort < 0 ? 0 : config.maintenancePort,
      portFile: config.maintenancePortFile,
      host: "127.0.0.1", // Maintenance always on localhost
      mainServerPort: effectivePort,
      getDiagnostics: createMaintenanceDiagnostics({
        claudeTranscripts,
        sessionIndex: sessionIndexService,
        sessionCatalog,
        providerSessionWatchers,
        externalTracker,
        liveWorktree: projectWorktreeSubscriptionManager,
      }),
    });
    markStartup("maintenance server started");
  }

  // No waiting input may run until all startup/binding work has succeeded.
  await completeQueueRecovery(async () => {
    await restoreRestartQueues(reattached ? queueRestartRecord : undefined, {
      projectQueueService,
      sessionQueuePersistenceService,
      sessionMetadataService,
      supervisor,
      getGlobalInstructions: () =>
        effectiveGlobalInstructions(serverSettingsService),
    });
  });
  queueRestartForShutdown = queueRestartHandoff;

  logStartupSummary();
}

startServer().catch((error) => {
  console.error("Failed to start server:", error);
  process.exit(1);
});
