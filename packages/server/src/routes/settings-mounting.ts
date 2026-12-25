import type { HttpBindings } from "@hono/node-server";
import { idleReapHoursToMs, idleReapMsToHours } from "@yep-anywhere/shared";
import type { Hono } from "hono";
import type { createMediaGalleryRuntime } from "../media/media-gallery-runtime.js";
import type { SessionMetadataService } from "../metadata/index.js";
import { updateAllowedHosts } from "../middleware/allowed-hosts.js";
import { updateFileAccess } from "../middleware/file-access.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { RemoteSessionService } from "../remote-access/index.js";
import { ClaudeGatewayProvider } from "../sdk/providers/claude-gateway.js";
import { ClaudeOllamaProvider } from "../sdk/providers/claude-ollama.js";
import { syncGatewayServiceExports } from "../sdk/providers/gatewayServiceExport.js";
import { grokACPProvider } from "../sdk/providers/grok-acp.js";
import type { BrowserSettingsBackupService } from "../services/BrowserSettingsBackupService.js";
import { gatewayEffortProbeCache } from "../services/GatewayEffortProbe.js";
import type { ProjectQueueScheduler } from "../services/ProjectQueueScheduler.js";
import type { PublicShareService } from "../services/PublicShareService.js";
import type { RendezWatchService } from "../services/RendezWatchService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { HostAwakeService } from "../services/host-awake/HostAwakeService.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { createBrowserSettingsBackupRoutes } from "./browser-settings-backup.js";
import { createNewSessionBootstrapRead } from "./new-session-bootstrap.js";
import { createSettingsRoutes } from "./settings.js";

/** The AppOptions services the settings routes read. */
interface SettingsMountOptions {
  remoteSessionService?: RemoteSessionService;
  sessionMetadataService?: SessionMetadataService;
  browserSettingsBackupService?: BrowserSettingsBackupService;
  limitedUserBrowserDefaultsService?: BrowserSettingsBackupService;
  serverSettingsService?: ServerSettingsService;
  hostAwakeService?: HostAwakeService;
  publicShareService?: PublicShareService;
}

/** createApp locals the settings routes read or apply changes to. */
interface SettingsMountDeps {
  mediaGallery: ReturnType<typeof createMediaGalleryRuntime>;
  projectStoragePolicy: ProjectStoragePolicy;
  rendezWatch: RendezWatchService | undefined;
  projectQueueScheduler: ProjectQueueScheduler | undefined;
  supervisor: Supervisor;
}

/**
 * Mounts the server settings routes, with the hooks that apply a saved setting
 * to the running services, and the two stored browser-settings slots.
 */
export function mountSettingsRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: SettingsMountOptions,
  {
    mediaGallery,
    projectStoragePolicy,
    rendezWatch,
    projectQueueScheduler,
    supervisor,
  }: SettingsMountDeps,
): void {
  if (options.serverSettingsService) {
    app.route(
      "/api/settings",
      createSettingsRoutes({
        serverSettingsService: options.serverSettingsService,
        onMediaGallerySettingsChanged: mediaGallery.applySettings,
        newSessionBootstrap: createNewSessionBootstrapRead(app),
        projectStoragePolicy,
        hostAwakeService: options.hostAwakeService,
        sessionMetadataService: options.sessionMetadataService,
        getRendezStatus: rendezWatch ? () => rendezWatch.status() : undefined,
        onAllowedHostsChanged: updateAllowedHosts,
        onFileAccessChanged: updateFileAccess,
        onRemoteSessionPersistenceChanged: options.remoteSessionService
          ? (enabled) =>
              options.remoteSessionService?.setDiskPersistenceEnabled(enabled)
          : undefined,
        onClaudeGatewaySettingsChanged: async (settings) => {
          // Applied before the services are, so a read triggered by the
          // reconfigure already sees the current answer about whether to ask.
          gatewayEffortProbeCache.setEnabled(settings.effortDetection ?? true);
          await ClaudeGatewayProvider.configureGatewayServices(settings);
          // The export mirrors the configured list, so it re-syncs on every
          // change rather than only when the export itself is toggled.
          await syncGatewayServiceExports({
            services: settings.services,
            enabled: settings.exportToProviderClis ?? false,
          });
        },
        onOllamaUrlChanged: (url) => {
          ClaudeOllamaProvider.setOllamaUrl(url);
        },
        onProjectQueueReadinessChanged: () => {
          projectQueueScheduler?.readinessSettingsChanged();
        },
        onOllamaSystemPromptChanged: (prompt) => {
          ClaudeOllamaProvider.setSystemPrompt(prompt);
        },
        onOllamaUseFullSystemPromptChanged: (enabled) => {
          ClaudeOllamaProvider.setUseFullSystemPrompt(enabled);
        },
        onGrokBuildUseXaiApiKeyChanged: (enabled) => {
          grokACPProvider.setUseAmbientXaiApiKey(enabled);
        },
        getIdleReapHours: () =>
          idleReapMsToHours(supervisor.getIdleTimeoutMs()),
        onIdleReapHoursChanged: (hours) => {
          supervisor.updateIdleTimeoutMs(idleReapHoursToMs(hours));
        },
        publicShareService: options.publicShareService,
      }),
    );
  }
  if (options.browserSettingsBackupService) {
    app.route(
      "/api/settings/browser-backup",
      createBrowserSettingsBackupRoutes({
        browserSettingsBackupService: options.browserSettingsBackupService,
      }),
    );
  }
  if (options.limitedUserBrowserDefaultsService) {
    // Same slot shape as the backup above; limitedUserPolicy lets limited
    // users read it and refuses their writes.
    app.route(
      "/api/settings/limited-user-defaults",
      createBrowserSettingsBackupRoutes({
        browserSettingsBackupService: options.limitedUserBrowserDefaultsService,
      }),
    );
  }
}
