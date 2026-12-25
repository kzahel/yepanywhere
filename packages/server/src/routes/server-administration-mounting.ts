import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import { join } from "node:path";
import type { ArtifactServer } from "../artifacts/ArtifactServer.js";
import { vhostAppControlAvailable } from "../artifacts/VhostAppControl.js";
import type { ArtifactConfig } from "../artifacts/config.js";
import { clientVhostSite } from "../artifacts/vhosts.js";
import type { AuthService } from "../auth/AuthService.js";
import type { DesktopBootstrapService } from "../desktop/DesktopBootstrapService.js";
import type { DeviceBridgeService } from "../device/DeviceBridgeService.js";
import type { DraftStore } from "../drafts/DraftStore.js";
import type { SessionIndexService } from "../indexes/index.js";
import type { SessionMetadataService } from "../metadata/index.js";
import { corsMiddleware } from "../middleware/security.js";
import {
  type NetworkListenerControl,
  formatListenerAddress,
} from "../network/listeners.js";
import type { NotificationService } from "../notifications/index.js";
import type { PeerAccessManager } from "../peer-api/manager.js";
import type { NativePushService } from "../push/NativePushService.js";
import { appProviderRuntime } from "../sdk/app-provider-runtime.js";
import { agentSelfEnabled } from "../sdk/providers/agent-self.js";
import { isProviderRuntimeHostAvailable } from "../sdk/providers/index.js";
import type { BrowserSettingsBackupService } from "../services/BrowserSettingsBackupService.js";
import type { NetworkBindingService } from "../services/NetworkBindingService.js";
import type { RendezCompose } from "../services/RendezCompose.js";
import type { SecurityClientService } from "../services/SecurityClientService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { SpeechBackendRegistry } from "../services/voice/registry.js";
import { getSessionSandboxAvailability } from "../session-sandbox.js";
import type { DiscoverySqliteService } from "../storage/discovery-sqlite.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { EventBus } from "../watcher/index.js";
import { createClientLogsRoutes } from "./client-logs.js";
import { createEnvSettingsRoutes } from "./env-settings.js";
import { health } from "./health.js";
import { createNetworkBindingRoutes } from "./network-binding.js";
import { createOnboardingRoutes } from "./onboarding.js";
import { createServerAdminRoutes } from "./server-admin.js";
import { createServerInfoRoutes } from "./server-info.js";
import { createSessionIndexRoutes } from "./session-index.js";
import type { VersionRouteOptions } from "./version.js";

/** The AppOptions values the server administration routes read. */
interface ServerAdministrationMountOptions {
  getLatestVersion?: VersionRouteOptions["getLatestVersion"];
  artifacts?: ArtifactConfig;
  eventBus?: EventBus;
  notificationService?: NotificationService;
  sessionMetadataService?: SessionMetadataService;
  sessionIndexService?: SessionIndexService;
  authService?: AuthService;
  peerAccess?: PeerAccessManager;
  authDisabled?: boolean;
  desktopAuthToken?: string;
  desktopBootstrapService?: DesktopBootstrapService;
  desktopRuntime?: boolean;
  securityClientService?: SecurityClientService;
  nativePushService?: NativePushService;
  serverHost?: string;
  serverPort?: number;
  installId?: string;
  dataDir?: string;
  networkBindingService?: NetworkBindingService;
  networkBindingCallbackHolder?: { listeners?: NetworkListenerControl };
  browserSettingsBackupService?: BrowserSettingsBackupService;
  serverSettingsService?: ServerSettingsService;
  deviceBridgeService?: DeviceBridgeService;
  voiceInputEnabled?: boolean;
  speechBackendRegistry?: SpeechBackendRegistry;
}

/** createApp locals the server administration routes read. */
interface ServerAdministrationMountDeps {
  machineControlMounted: boolean;
  discoverySqlite: DiscoverySqliteService;
  draftStore: DraftStore | undefined;
  rendezCompose: RendezCompose | undefined;
  /** Asked per request: issue associations are mounted after these routes. */
  getIssueAssociationsAvailable: () => boolean;
  artifactServer: ArtifactServer;
  effectiveDataDir: string;
  supervisor: Supervisor;
  disposeSessionReaders: () => Promise<void>;
}

/**
 * Mounts the routes that describe and administer the server process: health,
 * version and capabilities, listen addresses, startup environment, restart,
 * session index, network binding, onboarding and client logs.
 */
export function mountServerAdministrationRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: ServerAdministrationMountOptions,
  {
    machineControlMounted,
    discoverySqlite,
    draftStore,
    rendezCompose,
    getIssueAssociationsAvailable,
    artifactServer,
    effectiveDataDir,
    supervisor,
    disposeSessionReaders,
  }: ServerAdministrationMountDeps,
): void {
  const isLocalAuthEnforced = (): boolean =>
    options.authDisabled !== true &&
    options.authService !== undefined &&
    !options.authService.isLocalhostOpen() &&
    (options.authService.isEnabled() ||
      Boolean(options.desktopAuthToken || options.desktopBootstrapService));

  // Health check (outside /api — needs CORS for Tauri desktop app)
  app.use("/health", corsMiddleware);
  app.use("/health/*", corsMiddleware);
  app.route("/health", health);

  // Version check (outside /api for easy access)
  app.route(
    "/api/version",
    appProviderRuntime.versionRoutes({
      getLatestVersion: options.getLatestVersion,
      collectionQueryUpdatesAvailable: !!options.eventBus,
      installedMachineControlAvailable: machineControlMounted,
      agentSessionViewAvailable: agentSelfEnabled(),
      peerConnectionsAvailable: !!options.peerAccess,
      agentApiAvailable: ["darwin", "linux", "win32"].includes(
        process.platform,
      ),
      // Windows pairs only with a hosted router; local connect refuses there.
      agentAuthRouterAvailable: Boolean(options.sessionMetadataService),
      getSqliteStatus: () => discoverySqlite.getStatus(),
      getDraftSyncAvailable: () => Boolean(draftStore),
      getRendezComposeAvailable: () => Boolean(rendezCompose),
      getIssueAssociationsAvailable,
      vhostAppControlAvailable,
      getArtifactViewerStatus: () => ({
        ...artifactServer.config,
        vhostSites: (artifactServer.config.vhostSites ?? []).map(
          clientVhostSite,
        ),
        available: artifactServer.available,
        locked:
          options.artifacts !== undefined || !options.serverSettingsService,
        defaultLocalOrigin: `http://artifacts.localhost:${options.serverPort ?? 3400}`,
      }),
      browserSettingsBackupAvailable: !!options.browserSettingsBackupService,
      securityClientAuditAvailable: !!options.securityClientService,
      nativePush: options.nativePushService?.version(),
      getDeviceBridgeState: () => {
        if (!options.deviceBridgeService) return "unavailable";
        return options.deviceBridgeService.hasBinary()
          ? "available"
          : "downloadable";
      },
      getDeviceBridgeStatus: ({ forceRefresh } = {}) => {
        if (!options.deviceBridgeService) {
          return Promise.resolve({ state: "unavailable" as const });
        }
        return options.deviceBridgeService.getBridgeStatus({ forceRefresh });
      },
      isDeviceBridgeEnabled: () =>
        options.serverSettingsService?.getSetting("deviceBridgeEnabled") ??
        false,
      installId: options.installId,
      voiceInputEnabled: options.voiceInputEnabled,
      getEnabledVoiceBackends: () =>
        options.speechBackendRegistry?.enabledIds() ?? [],
      getVoiceBackendStatuses: () =>
        options.speechBackendRegistry?.allInfo() ?? [],
      getVoiceBackendCapabilities: () =>
        options.speechBackendRegistry?.enabledCapabilities() ?? {},
      getClientDefaults: () =>
        options.serverSettingsService?.getSetting("clientDefaults"),
      getSessionSandboxAvailability: async (availabilityOptions) => ({
        ...(await getSessionSandboxAvailability({
          ...availabilityOptions,
          stateRoot: join(effectiveDataDir, "session-sandboxes"),
        })),
        localAuthEnforced: isLocalAuthEnforced(),
      }),
      desktopRuntime: options.desktopRuntime,
      providerHostControlAvailable: isProviderRuntimeHostAvailable(),
      isLiveWorktreeMonitoringEnabled: () =>
        options.serverSettingsService?.getSetting(
          "liveWorktreeMonitoringEnabled",
        ) ?? false,
    }),
  );

  // Server info (host/port binding info for Local Access settings)
  if (options.serverHost && options.serverPort !== undefined) {
    app.route(
      "/api/server-info",
      createServerInfoRoutes({
        host: options.serverHost,
        port: () =>
          options.networkBindingCallbackHolder?.listeners?.current()
            .localhostPort ??
          options.serverPort ??
          0,
        installId: options.installId,
        deviceBridgeAvailable: !!options.deviceBridgeService?.hasBinary(),
      }),
    );
  }

  // Documented startup env vars (read-only; secrets redacted server-side).
  // The HOST entry is annotated with the live listen addresses; read the holder
  // lazily since its getter is set after startServer() binds.
  app.route(
    "/api/env-settings",
    createEnvSettingsRoutes({
      getActiveListeners: () =>
        options.networkBindingCallbackHolder?.listeners
          ?.activeAddresses()
          .map(formatListenerAddress) ?? [],
    }),
  );

  // Server admin routes (restart, always available for remote relay)
  app.route(
    "/api/server",
    createServerAdminRoutes({
      supervisor,
      notificationService: options.notificationService,
      beforeRestart: disposeSessionReaders,
    }),
  );

  if (options.sessionIndexService) {
    app.route(
      "/api/session-index",
      createSessionIndexRoutes({
        sessionIndexService: options.sessionIndexService,
      }),
    );
  }

  // Network binding routes (runtime port/interface configuration)
  if (
    options.networkBindingService &&
    options.networkBindingCallbackHolder &&
    options.eventBus
  ) {
    app.route(
      "/api/network-binding",
      createNetworkBindingRoutes({
        networkBindingService: options.networkBindingService,
        eventBus: options.eventBus,
        listeners: () => options.networkBindingCallbackHolder?.listeners,
      }),
    );
  }

  // Onboarding routes (first-run wizard state)
  if (options.dataDir) {
    app.route(
      "/api/onboarding",
      createOnboardingRoutes({
        dataDir: options.dataDir,
        completeByDefault: options.desktopRuntime === true,
      }),
    );
  }

  // Client logs routes (remote log collection for connection diagnostics)
  if (options.dataDir) {
    app.route(
      "/api/client-logs",
      createClientLogsRoutes({ dataDir: options.dataDir }),
    );
  }
}
