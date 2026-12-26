import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import type { DeviceBridgeService } from "../device/DeviceBridgeService.js";
import type { createMediaThumbnailService } from "../media/MediaThumbnailService.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { PushService } from "../push/index.js";
import { createPushRoutes } from "../push/routes.js";
import type { BrowserProfileService } from "../services/BrowserProfileService.js";
import type { ConnectedBrowsersService } from "../services/ConnectedBrowsersService.js";
import type { RendezDraftDelivery } from "../services/RendezDraftDelivery.js";
import type { SafeRestartService } from "../services/SafeRestartService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { SpeechBackendRegistry } from "../services/voice/registry.js";
import type { SpeechBackendInstallService } from "../services/voice/speechBackendInstall.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { AttachmentStagingService } from "../uploads/AttachmentStagingService.js";
import type { EventBus } from "../watcher/index.js";
import { createActivityRoutes } from "./activity.js";
import { createAndroidHostSummaryRoutes } from "./android-host-summary.js";
import { readAuthenticatedJson } from "./authenticated-json-read.js";
import { createBrowserProfilesRoutes } from "./browser-profiles.js";
import { createConnectionsRoutes } from "./connections.js";
import { createDebugStreamingRoutes } from "./debug-streaming.js";
import { createDevRoutes } from "./dev.js";
import { createDeviceRoutes } from "./devices.js";
import { createSpeechRoutes } from "./speech.js";
import { type UploadDeps, createUploadRoutes } from "./upload.js";

/** The AppOptions values the client channel routes read. */
interface ClientChannelMountOptions {
  eventBus?: EventBus;
  upgradeWebSocket?: UploadDeps["upgradeWebSocket"];
  pushService?: PushService;
  maxUploadSizeBytes?: number;
  dataDir?: string;
  connectedBrowsers?: ConnectedBrowsersService;
  browserProfileService?: BrowserProfileService;
  serverSettingsService?: ServerSettingsService;
  deviceBridgeService?: DeviceBridgeService;
  speechBackendRegistry?: SpeechBackendRegistry;
  envVoiceBackends?: string[];
  speechBackendInstallService?: SpeechBackendInstallService;
  xaiSttApiKey?: string;
  shareXaiSttApiKeyWithClients?: boolean;
}

/** createApp locals the client channel routes read. */
interface ClientChannelMountDeps {
  scanner: ProjectScanner;
  supervisor: Supervisor;
  attachmentStagingService: AttachmentStagingService;
  rendezDraftDelivery: RendezDraftDelivery | undefined;
  projectStoragePolicy: ProjectStoragePolicy;
  mediaThumbnails: ReturnType<typeof createMediaThumbnailService>;
  safeRestartService: SafeRestartService | undefined;
  sessionReadLifetime: AbortController;
  isManualReloadMode: boolean;
}

/**
 * Mounts the channels between connected clients and the server: browser
 * connections and profiles, device streaming, uploads, speech, push, the
 * Android host summary and the activity stream, then the development-only
 * reload and debug streams.
 */
export function mountClientChannelRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: ClientChannelMountOptions,
  {
    scanner,
    supervisor,
    attachmentStagingService,
    rendezDraftDelivery,
    projectStoragePolicy,
    mediaThumbnails,
    safeRestartService,
    sessionReadLifetime,
    isManualReloadMode,
  }: ClientChannelMountDeps,
): void {
  // Connections routes (list connected browser profiles)
  if (options.connectedBrowsers) {
    app.route(
      "/api/connections",
      createConnectionsRoutes({
        connectedBrowsers: options.connectedBrowsers,
        pushService: options.pushService,
      }),
    );
  }

  // Browser profiles routes (list browser profiles with origins)
  if (options.browserProfileService) {
    app.route(
      "/api/browser-profiles",
      createBrowserProfilesRoutes({
        browserProfileService: options.browserProfileService,
        pushService: options.pushService,
      }),
    );
  }

  // Emulator streaming routes (Android emulator remote control)
  if (options.deviceBridgeService) {
    app.route(
      "/api/devices",
      createDeviceRoutes({
        deviceBridgeService: options.deviceBridgeService,
        serverSettingsService: options.serverSettingsService,
      }),
    );
  }

  // Upload routes (WebSocket file uploads)
  if (options.upgradeWebSocket) {
    app.route(
      "/api",
      createUploadRoutes({
        scanner,
        upgradeWebSocket: options.upgradeWebSocket,
        maxUploadSizeBytes: options.maxUploadSizeBytes,
        attachmentStagingService,
        rendezDraftDelivery,
        storagePolicy: projectStoragePolicy,
        sessionMetadataService: supervisor.getSessionMetadataService(),
        thumbnails: mediaThumbnails,
      }),
    );
  }

  // Speech audio WebSocket route
  if (options.upgradeWebSocket && options.speechBackendRegistry) {
    app.route(
      "/api/speech",
      createSpeechRoutes({
        speechBackendRegistry: options.speechBackendRegistry,
        upgradeWebSocket: options.upgradeWebSocket,
        dataDir: options.dataDir,
        serverSettingsService: options.serverSettingsService,
        xaiSttApiKey: options.xaiSttApiKey,
        shareXaiSttApiKeyWithClients: options.shareXaiSttApiKeyWithClients,
        envVoiceBackends: options.envVoiceBackends,
        speechBackendInstallService: options.speechBackendInstallService,
        safeRestartService,
      }),
    );
  }

  // Push notification routes
  if (options.pushService) {
    app.route(
      "/api/push",
      createPushRoutes({ pushService: options.pushService }),
    );
  }

  // This native-only count stream is paired with the app-private Android runtime.
  // Hosted clients never depend on it; older staged payloads yield HTTP 404.
  if (process.env.YEP_ANDROID_SAF_SOCKET && options.eventBus) {
    app.route(
      "/api/android-host",
      createAndroidHostSummaryRoutes({
        supervisor,
        eventBus: options.eventBus,
      }),
    );
  }

  if (options.eventBus) {
    app.route(
      "/api/activity",
      createActivityRoutes({
        signal: sessionReadLifetime.signal,
        readJson: (context, path, signal) =>
          readAuthenticatedJson(app, context, path, signal),
        eventBus: options.eventBus,
        connectedBrowsers: options.connectedBrowsers,
        browserProfileService: options.browserProfileService,
      }),
    );

    // Dev routes (manual reload workflow) - mounted when manual reload is enabled
    if (isManualReloadMode) {
      console.log("[Dev] Mounting dev routes at /api/dev");
      app.route(
        "/api/dev",
        createDevRoutes({
          eventBus: options.eventBus,
          safeRestartService,
        }),
      );
    }
  }

  // Debug streaming routes (always mounted in dev, useful for debugging markdown rendering)
  if (process.env.NODE_ENV !== "production") {
    app.route("/api/debug", createDebugStreamingRoutes());
  }
}
