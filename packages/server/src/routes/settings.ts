import { createCliInstallationRoutes } from "./cli-installations.js";
import { createGatewayServiceRoutes } from "./gateway-services.js";
/**
 * Server settings API routes
 */

import {
  NEW_SESSION_BOOTSTRAP,
  type GatewayService,
  parseInstructionRestorationSettings,
} from "@yep-anywhere/shared";
import type { MediaGallerySettings } from "@yep-anywhere/shared/media-gallery";
import { Hono, type Context } from "hono";
import type { RendezWatchStatus } from "../services/RendezWatchService.js";
import { InstructionPackets } from "../sdk/providers/instruction-packets.js";
import { PRINCIPAL_VARIABLE, type Principal } from "../auth/principal.js";
import {
  type FileAccessSettings,
  getFileAccessInfo,
} from "../middleware/file-access.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import { defaultGatewayServiceExportPaths } from "../sdk/providers/gatewayServiceExport.js";
import type { PublicShareService } from "../services/PublicShareService.js";
import type { HostAwakeService } from "../services/host-awake/HostAwakeService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { ServerSettings } from "../services/server-settings.js";
import { CommittedSettingsSaveError } from "../services/ServerSettingsService.js";
import { readSettingsUpdate } from "./settings-update-request.js";

export interface SettingsRoutesDeps {
  serverSettingsService: ServerSettingsService;
  newSessionBootstrap?: (context: Context) => Response | Promise<Response>;
  /** Shared resolver and transition owner for project-scoped YA storage. */
  projectStoragePolicy?: ProjectStoragePolicy;
  /** Server-stored per-session cache-billing evidence log. */
  sessionMetadataService?: SessionMetadataService;
  onMediaGallerySettingsChanged?: (settings: MediaGallerySettings) => void;
  /** Callback to apply allowedHosts changes at runtime */
  onAllowedHostsChanged?: (value: string | undefined) => void;
  /** Callback to apply fileAccess changes at runtime */
  onFileAccessChanged?: (value: FileAccessSettings | undefined) => void;
  /** Callback to apply remote session persistence changes at runtime */
  onRemoteSessionPersistenceChanged?: (
    enabled: boolean,
  ) => Promise<void> | void;
  /** Callback to apply Claude Gateway transport settings at runtime. */
  onClaudeGatewaySettingsChanged?: (settings: {
    services: readonly GatewayService[];
    /** Whether the services are also published for the provider CLIs. */
    exportToProviderClis?: boolean;
    /** Whether endpoints are asked which thinking efforts they accept. */
    effortDetection?: boolean;
    defaultServiceId?: string;
    disableAgent: boolean;
    disablePlanMode: boolean;
  }) => Promise<void> | void;
  /** Callback to apply Ollama URL changes at runtime */
  onOllamaUrlChanged?: (url: string | undefined) => void;
  onProjectQueueReadinessChanged?: () => void;
  /** Callback to apply Ollama system prompt changes at runtime */
  onOllamaSystemPromptChanged?: (prompt: string | undefined) => void;
  /** Callback to apply Ollama full system prompt toggle at runtime */
  onOllamaUseFullSystemPromptChanged?: (enabled: boolean) => void;
  /** Callback to apply Grok Build XAI_API_KEY opt-in at runtime */
  onGrokBuildUseXaiApiKeyChanged?: (enabled: boolean) => void;
  /** Current effective idle-reap grace, including legacy env fallback. */
  getIdleReapHours?: () => number;
  /** Callback to apply idle-reap grace changes to existing processes. */
  onIdleReapHoursChanged?: (hours: number) => void;
  /** Public share storage, used to revoke existing shares when disabled */
  publicShareService?: PublicShareService;
  /** Process-global host-awake policy and status owner. */
  hostAwakeService?: HostAwakeService;
  /** Which projects' .rendez observers are running. */
  getRendezStatus?: () => RendezWatchStatus;
}

/**
 * The settings fields a limited user's client reads to render the app and
 * default their own work. Everything else — secrets such as the webhook token,
 * host inventory such as remote executors, gateway and Ollama endpoints and
 * start commands, file-access prefixes, the readiness command, and global
 * instructions — stays with the superuser. An allowlist, so a field added
 * later is withheld until someone lists it.
 * Contract: topics/limited-users.md § Delivery v1 — Authorization.
 */
const LIMITED_USER_SETTINGS_FIELDS = [
  "clientDefaults",
  "newSessionDefaults",
  "serviceWorkerEnabled",
  "limitedUsersEnabled",
  "publicSharesEnabled",
  "sourceReviewSubmissionsEnabled",
  "hostProcessObservabilityEnabled",
  "hostIdentity",
  "longContextEffortWarning",
  "deferredJoinWindowSeconds",
  "composeAnchorsEnabled",
  "turnTimestamps",
  "composerSteerTakes",
  "combineSteeredMessages",
  "mediaGallery",
  "projectQueueQuietSeconds",
  "clearloopInactivitySeconds",
] as const satisfies readonly (keyof ServerSettings)[];

/** The settings document as a limited user may read it. */
function projectSettingsForLimitedUser(
  settings: ServerSettings,
): Partial<ServerSettings> {
  const projected: Record<string, unknown> = {};
  for (const field of LIMITED_USER_SETTINGS_FIELDS) {
    if (settings[field] !== undefined) projected[field] = settings[field];
  }
  return projected as Partial<ServerSettings>;
}

/** Why the host cannot enter a newly chosen awake mode, if it cannot. */
async function unsupportedHostAwakeMode(
  hostAwakeService: HostAwakeService | undefined,
  requested: ServerSettings["hostAwakeMode"] | undefined,
  current: ServerSettings["hostAwakeMode"],
) {
  if (
    !hostAwakeService ||
    !requested ||
    requested === "off" ||
    requested === current
  )
    return undefined;
  const check = await hostAwakeService.checkSupport(requested);
  if (check.ok) return undefined;
  return {
    error:
      check.status.reason ?? "The requested host-awake mode is unavailable",
    status: check.status,
  };
}

async function persistSettingsUpdate(
  serverSettingsService: ServerSettingsService,
  projectStoragePolicy: ProjectStoragePolicy | undefined,
  updates: Partial<ServerSettings>,
) {
  let durabilityError: CommittedSettingsSaveError | undefined;
  const persistSettings = async () => {
    try {
      return await serverSettingsService.updateSettings(updates);
    } catch (error) {
      if (!(error instanceof CommittedSettingsSaveError)) throw error;
      // The replacement happened. Complete storage transitions and runtime
      // callbacks before reporting the durability failure to the client.
      durabilityError = error;
      return error.settings;
    }
  };
  const settings =
    updates.projectDirectoryStorage !== undefined && projectStoragePolicy
      ? await projectStoragePolicy.transitionMode(
          updates.projectDirectoryStorage,
          persistSettings,
        )
      : await persistSettings();
  return { settings, durabilityError };
}

/** Applies queue-readiness, host, file and remote-session changes. */
async function applyAccessSettings(
  deps: SettingsRoutesDeps,
  updates: Partial<ServerSettings>,
  settings: ServerSettings,
): Promise<void> {
  const {
    onAllowedHostsChanged,
    onFileAccessChanged,
    onRemoteSessionPersistenceChanged,
  } = deps;
  if ("projectQueueReadinessCheck" in updates) {
    deps.onProjectQueueReadinessChanged?.();
  }
  if ("allowedHosts" in updates && onAllowedHostsChanged) {
    onAllowedHostsChanged(settings.allowedHosts);
  }
  if ("fileAccess" in updates && onFileAccessChanged) {
    onFileAccessChanged(settings.fileAccess);
  }
  if (
    "persistRemoteSessionsToDisk" in updates &&
    onRemoteSessionPersistenceChanged
  ) {
    await onRemoteSessionPersistenceChanged(
      settings.persistRemoteSessionsToDisk,
    );
  }
}

const CLAUDE_GATEWAY_SETTINGS_FIELDS = [
  "claudeGatewayUrl",
  "claudeGatewayStartCommand",
  "claudeGatewayDisableAgent",
  "claudeGatewayDisablePlanMode",
  "gatewayServices",
  "defaultGatewayServiceId",
  "gatewayServiceExportEnabled",
  "gatewayServiceEffortDetection",
] as const satisfies readonly (keyof ServerSettings)[];

/** Applies Ollama, Claude Gateway and Grok Build transport changes. */
async function applyProviderSettings(
  deps: SettingsRoutesDeps,
  updates: Partial<ServerSettings>,
  settings: ServerSettings,
): Promise<void> {
  const {
    onClaudeGatewaySettingsChanged,
    onOllamaUrlChanged,
    onOllamaSystemPromptChanged,
    onOllamaUseFullSystemPromptChanged,
    onGrokBuildUseXaiApiKeyChanged,
  } = deps;
  if ("ollamaUrl" in updates && onOllamaUrlChanged) {
    onOllamaUrlChanged(settings.ollamaUrl);
  }
  if (
    CLAUDE_GATEWAY_SETTINGS_FIELDS.some((field) => field in updates) &&
    onClaudeGatewaySettingsChanged
  ) {
    // Persisted settings are already reconciled, so the list and the
    // legacy keys agree by the time the runtime sees them.
    await onClaudeGatewaySettingsChanged({
      exportToProviderClis: settings.gatewayServiceExportEnabled ?? false,
      effortDetection: settings.gatewayServiceEffortDetection ?? true,
      services: settings.gatewayServices ?? [],
      ...(settings.defaultGatewayServiceId
        ? { defaultServiceId: settings.defaultGatewayServiceId }
        : {}),
      disableAgent: settings.claudeGatewayDisableAgent,
      disablePlanMode: settings.claudeGatewayDisablePlanMode,
    });
  }
  if ("ollamaSystemPrompt" in updates && onOllamaSystemPromptChanged) {
    onOllamaSystemPromptChanged(settings.ollamaSystemPrompt);
  }
  if (
    "ollamaUseFullSystemPrompt" in updates &&
    onOllamaUseFullSystemPromptChanged
  ) {
    onOllamaUseFullSystemPromptChanged(
      settings.ollamaUseFullSystemPrompt ?? false,
    );
  }
  if ("grokBuildUseXaiApiKey" in updates && onGrokBuildUseXaiApiKeyChanged) {
    onGrokBuildUseXaiApiKeyChanged(settings.grokBuildUseXaiApiKey ?? false);
  }
}

export function createSettingsRoutes(deps: SettingsRoutesDeps) {
  const app = new Hono<{
    Variables: Record<typeof PRINCIPAL_VARIABLE, Principal>;
  }>();
  app.route(
    "/cli-installations",
    createCliInstallationRoutes(deps.serverSettingsService),
  );
  app.route(
    "/gateway-services",
    createGatewayServiceRoutes(deps.serverSettingsService),
  );
  let settingsUpdateTail: Promise<void> = Promise.resolve();
  const serializeSettingsUpdate = <T>(
    operation: () => Promise<T>,
  ): Promise<T> => {
    const result = settingsUpdateTail.then(operation);
    settingsUpdateTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  const {
    serverSettingsService,
    projectStoragePolicy,
    sessionMetadataService,
    getIdleReapHours,
    onIdleReapHoursChanged,
    publicShareService,
    hostAwakeService,
  } = deps;

  /**
   * GET /api/settings
   * Get all server settings; a limited user gets only their projection.
   */
  app.get("/", (c) => {
    if (
      deps.newSessionBootstrap &&
      c.req.query("bootstrap") === NEW_SESSION_BOOTSTRAP &&
      c.req.header("Accept")?.includes("text/event-stream")
    )
      return deps.newSessionBootstrap(c);
    const settings = serverSettingsService.getSettings();
    const principal = c.get(PRINCIPAL_VARIABLE) as Principal | undefined;
    if (principal && principal.kind !== "superuser") {
      return c.json({ settings: projectSettingsForLimitedUser(settings) });
    }
    return c.json({
      settings: {
        ...settings,
        ...(getIdleReapHours ? { idleReapHours: getIdleReapHours() } : {}),
        // Where the provider-CLI export writes, so the client can state the
        // exact command that reaches each service. Server-derived like
        // idleReapHours above: reported, never accepted back.
        gatewayServiceExportPaths: defaultGatewayServiceExportPaths(),
      },
    });
  });

  /**
   * GET /api/settings/rendez/status
   * Projects whose .rendez observer is running; empty when none is.
   */
  app.get("/rendez/status", (c) => {
    const principal = c.get(PRINCIPAL_VARIABLE);
    if (principal && principal.kind !== "superuser")
      return c.json({ error: "Administrator access required" }, 403);
    return c.json(deps.getRendezStatus?.() ?? { watching: [] });
  });

  app.post("/instruction-restoration/preview", async (c) => {
    const principal = c.get(PRINCIPAL_VARIABLE);
    if (principal && principal.kind !== "superuser")
      return c.json({ error: "Administrator access required" }, 403);
    const settings = parseInstructionRestorationSettings(
      await c.req.json().catch(() => null),
    );
    if (!settings?.pathPrefix)
      return c.json(
        { error: "Invalid instruction path prefix or pattern" },
        400,
      );
    try {
      return c.json(
        await new InstructionPackets(
          settings.pathPrefix,
          settings.pattern,
          process.cwd(),
        ).preview(),
      );
    } catch (error) {
      return c.json(
        { error: error instanceof Error ? error.message : String(error) },
        400,
      );
    }
  });

  app.get("/host-awake/status", async (c) => {
    if (!hostAwakeService) {
      return c.json({ error: "Host-awake status is unavailable" }, 404);
    }
    const status = await hostAwakeService.getStatus({
      forceRefresh: c.req.query("refresh") === "1",
    });
    return c.json({ status });
  });

  /**
   * GET /api/settings/cache-miss-billing/events
   * Read the server-stored prompt-cache billing evidence log.
   */
  app.get("/cache-miss-billing/events", (c) => {
    const rawLimit = Number(c.req.query("limit") ?? 200);
    const limit =
      Number.isFinite(rawLimit) && rawLimit > 0
        ? Math.min(Math.floor(rawLimit), 500)
        : 200;
    const includeExpectedExpiry = c.req.query("includeExpectedExpiry") === "1";
    return c.json({
      events:
        sessionMetadataService?.getCacheMissBillingEvents(limit, {
          includeExpectedExpiry,
        }) ?? [],
    });
  });

  /**
   * GET /api/settings/file-access
   * Read-only info for the File access settings UI: whether an env var pins
   * the allow-set, plus the resolved temp/uploads/home prefixes for hints.
   */
  app.get("/file-access", (c) => {
    return c.json(getFileAccessInfo());
  });

  /**
   * PUT /api/settings
   * Update server settings
   */
  app.put("/", (c) =>
    serializeSettingsUpdate(async () => {
      const body = await c.req.json<Partial<ServerSettings>>();
      const read = readSettingsUpdate(c, body, serverSettingsService);
      if ("refusal" in read) return read.refusal;
      const { updates } = read;

      const currentSettings = serverSettingsService.getSettings();
      const nextHostAwakeMode =
        updates.hostAwakeMode ?? currentSettings.hostAwakeMode;
      const hasHostAwakeUpdate =
        "hostAwakeMode" in updates || "hostAwakeBatteryFloorPercent" in updates;
      if (hasHostAwakeUpdate && !hostAwakeService) {
        return c.json({ error: "Host-awake control is unavailable" }, 503);
      }
      const unsupported = await unsupportedHostAwakeMode(
        hostAwakeService,
        updates.hostAwakeMode,
        currentSettings.hostAwakeMode,
      );
      if (unsupported) return c.json(unsupported, 409);

      const { settings, durabilityError } = await persistSettingsUpdate(
        serverSettingsService,
        projectStoragePolicy,
        updates,
      );
      if (updates.mediaGallery && settings.mediaGallery) {
        deps.onMediaGallerySettingsChanged?.(settings.mediaGallery);
      }
      if (updates.publicSharesEnabled === false && publicShareService) {
        await publicShareService.disableAndRevoke();
      }
      if (updates.publicSharesEnabled === true && publicShareService) {
        await publicShareService.enable();
      }

      const hostAwakeStatus =
        hasHostAwakeUpdate && hostAwakeService
          ? await hostAwakeService.apply(
              nextHostAwakeMode,
              settings.hostAwakeBatteryFloorPercent,
            )
          : undefined;

      await applyAccessSettings(deps, updates, settings);
      await applyProviderSettings(deps, updates, settings);
      if (typeof updates.idleReapHours === "number" && onIdleReapHoursChanged) {
        onIdleReapHoursChanged(updates.idleReapHours);
      } else if (
        updates.idleReapAtCacheExpiry !== undefined &&
        getIdleReapHours
      ) {
        onIdleReapHoursChanged?.(getIdleReapHours());
      }

      if (durabilityError) throw durabilityError;

      return c.json({
        settings: {
          ...settings,
          ...(getIdleReapHours ? { idleReapHours: getIdleReapHours() } : {}),
        },
        ...(hostAwakeStatus ? { hostAwakeStatus } : {}),
      });
    }),
  );

  return app;
}
