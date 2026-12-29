import {
  DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES,
  type ProviderName,
} from "@yep-anywhere/shared";
import { dirname, join } from "node:path";
import { artifactViewerAgentEnvironment } from "../artifacts/agentEnvironment.js";
import type { ArtifactServer } from "../artifacts/ArtifactServer.js";
import type { AgentServerTokens } from "../auth/AgentServerTokens.js";
import type { LimitedUsersService } from "../auth/LimitedUsersService.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import { limitedUserInstructionsForLaunch } from "../auth/limitedUserInstructions.js";
import type { ApiReadPort } from "../core-api/service.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { NotificationService } from "../notifications/index.js";
import type { PeerAccessManager } from "../peer-api/manager.js";
import type { ProjectDisplayNameResolver } from "../projects/paths.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import { noteGatewayServiceUsage } from "../sdk/providers/claude-gateway.js";
import { gatewayServiceUsage } from "../sdk/providers/gatewayServiceUsage.js";
import { getProvider } from "../sdk/providers/index.js";
import type { AgentProvider } from "../sdk/providers/types.js";
import type { PermissionMode } from "../sdk/types.js";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import type { BrowserDebugService } from "../services/BrowserDebugService.js";
import type { DirtyFileEditorService } from "../services/DirtyFileEditorService.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import type { SessionWakeService } from "../services/SessionWakeService.js";
import { CreationAttachments } from "../sessions/creation-attachments.js";
import type { createSessionSummaryReads } from "../sessions/session-summary-reads.js";
import {
  createSupervisorSessionSources,
  type SupervisorSessionSourceDeps,
} from "../sessions/supervisor-session-sources.js";
import type { AttachmentStagingService } from "../uploads/AttachmentStagingService.js";
import type { EventBus } from "../watcher/index.js";
import { Supervisor } from "./Supervisor.js";
import type { SupervisorOptions } from "./supervisor-options.js";

/** The AppOptions values the supervisor is constructed from. */
interface SupervisorConstructionOptions
  extends Pick<
    SupervisorOptions,
    "idleTimeoutMs" | "maxWorkers" | "idlePreemptThresholdMs" | "maxQueueSize"
  > {
  /** Explicit provider override; null suppresses ambient provider discovery. */
  provider?: AgentProvider | null;
  defaultPermissionMode?: PermissionMode;
  eventBus?: EventBus;
  notificationService?: NotificationService;
  sessionMetadataService?: SessionMetadataService;
  onSuccessfulProviderSession?: (
    sessionId: string,
    provider: ProviderName,
  ) => Promise<void>;
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  dirtyFileEditorService?: DirtyFileEditorService;
  peerAccess?: PeerAccessManager;
  limitedUsersService?: LimitedUsersService;
  userUsageService?: UserUsageService;
  serverSettingsService?: ServerSettingsService;
  modelInfoService?: ModelInfoService;
  getSessionWakeBaseUrl?: () => string | undefined;
  getBrowserDebugConnection?: () =>
    | { baseUrl: string; caCertificate?: string }
    | undefined;
}

/** createApp locals the supervisor and its callbacks read. */
interface SupervisorConstructionDeps
  extends SupervisorSessionSourceDeps,
    ReturnType<typeof createSessionSummaryReads> {
  /** The supervisor createApp holds, once this has returned it. */
  getSupervisor: () => Supervisor;
  attachmentStagingService: AttachmentStagingService;
  projectStoragePolicy: ProjectStoragePolicy;
  agentAuthRouter: AgentAuthRouter;
  projectDisplayName: ProjectDisplayNameResolver;
  toolResultMediaStore: ToolResultMediaStore;
  harnessRelationships: SupervisorOptions["harnessRelationships"];
  effectiveDataDir: string;
  agentServerTokens: AgentServerTokens;
  publicServerId: string;
  readAgentApi: ApiReadPort;
  artifactServer: ArtifactServer;
  browserDebugService: BrowserDebugService;
  sessionWakeService: SessionWakeService | undefined;
  sessionInput?: SupervisorOptions["sessionInput"];
}

/**
 * Constructs the supervisor from the server's options and services. Its
 * callbacks read the current settings each time they run.
 */
export function createAppSupervisor(
  options: SupervisorConstructionOptions,
  deps: SupervisorConstructionDeps,
): Supervisor {
  const {
    getSupervisor,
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
    sessionInput,
    getSessionSummary,
    getSessionListSummary,
  } = deps;
  const resolveConfiguredProvider = (
    providerName: ProviderName,
  ): AgentProvider | undefined => {
    const configuredProvider = options.provider;
    if (configuredProvider?.name === providerName) {
      return configuredProvider;
    }
    return configuredProvider === null
      ? undefined
      : (getProvider(providerName) ?? undefined);
  };
  const {
    resolveNativeSessionSource,
    recoverSessionLaunchSettings,
    readInstructionHistory,
  } = createSupervisorSessionSources(options, deps);
  return new Supervisor({
    sessionInput,
    creationAttachments: options.sessionMetadataService
      ? new CreationAttachments(
          join(
            dirname(attachmentStagingService.getStagingRoot()),
            "creation-inputs",
          ),
          attachmentStagingService,
          projectStoragePolicy,
          options.sessionMetadataService.creations,
        )
      : undefined,
    agentAuthRouter,
    projectDisplayName,
    getLimitedUserInstructions: (username) =>
      limitedUserInstructionsForLaunch(
        username,
        options.limitedUsersService,
        options.serverSettingsService,
      ),
    onProcessInventoryChanged: () => {
      // Auto-stopping gateway services watch the live process list.
      noteGatewayServiceUsage(gatewayServiceUsage(getSupervisor()));
    },
    provider:
      options.provider !== undefined
        ? options.provider
        : resolveConfiguredProvider("claude"),
    idleTimeoutMs: options.idleTimeoutMs,
    getIdleReapAtCacheExpiry: () =>
      options.serverSettingsService?.getSetting("idleReapAtCacheExpiry") ===
      true,
    defaultPermissionMode: options.defaultPermissionMode,
    eventBus: options.eventBus,
    sessionMetadataService: options.sessionMetadataService,
    notificationService: options.notificationService,
    ...(options.userUsageService
      ? {
          recordTokenUsage: (record) => {
            void options.userUsageService?.recordTokens(record);
          },
        }
      : {}),
    maxWorkers: options.maxWorkers,
    idlePreemptThresholdMs: options.idlePreemptThresholdMs,
    maxQueueSize: options.maxQueueSize,
    sessionQueuePersistenceService: options.sessionQueuePersistenceService,
    toolResultMediaStore,
    dirtyFileEditorService: options.dirtyFileEditorService,
    harnessRelationships,
    sandboxStateRoot: join(effectiveDataDir, "session-sandboxes"),
    onSuccessfulProviderSession: options.onSuccessfulProviderSession,
    mintAgentServerAccess: () => agentServerTokens.mint(),
    getAgentApiAccess: () =>
      options.serverSettingsService?.getSetting("agentApiEnabled") === true
        ? {
            serverId: publicServerId,
            read: readAgentApi,
            peerAccess: options.peerAccess?.agentAccess().enabled,
            peerGrantId: options.peerAccess?.agentAccess().grantId,
            management:
              options.serverSettingsService?.getSetting(
                "agentApiManagementEnabled",
              ) === true,
            commandGuide:
              options.serverSettingsService?.getSetting(
                "agentApiCommandGuideEnabled",
              ) === true,
          }
        : undefined,
    getSessionChildEnv: (sessionId) => {
      const wakeBaseUrl = options.getSessionWakeBaseUrl?.();
      const browserDebugConnection = options.getBrowserDebugConnection?.();
      const serverUrl = browserDebugConnection?.baseUrl ?? wakeBaseUrl;
      return {
        ...(serverUrl ? { AGENT_SERVER_URL: serverUrl } : {}),
        ...artifactViewerAgentEnvironment(artifactServer, serverUrl),
        ...(browserDebugConnection
          ? browserDebugService.getAgentEnvironment(
              browserDebugConnection.baseUrl,
              browserDebugConnection.caCertificate,
            )
          : {}),
        ...(wakeBaseUrl
          ? sessionWakeService?.environmentForSession(sessionId, wakeBaseUrl)
          : {}),
      };
    },
    // Persist observed context windows independently of client reads.
    onContextWindowObserved: options.modelInfoService
      ? (model, contextWindow, provider) =>
          options.modelInfoService?.recordContextWindow(
            model,
            contextWindow,
            provider,
          )
      : undefined,
    onSessionSummary: getSessionSummary,
    readSessionSummaryForResume: getSessionListSummary,
    resolveNativeSessionSource,
    recoverSessionLaunchSettings,
    getPromptCacheKeepaliveSettings: (providerName) => {
      const capability =
        resolveConfiguredProvider(providerName)?.promptCacheKeepalive;
      if (!capability?.supportsNoContextPollutionNudge) {
        return {
          enabled: false,
          inactivityMinutes: DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES,
        };
      }

      const saved = options.serverSettingsService?.getSetting(
        "promptCacheKeepalive",
      )?.providers?.[providerName];
      const mode = saved?.mode ?? capability.defaultMode;
      const inactivityMinutes =
        saved?.inactivityMinutes ??
        capability.defaultInactivityMinutes ??
        DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES;
      return {
        enabled: mode === "auto",
        inactivityMinutes,
      };
    },
    getInstructionRestorationSettings: () =>
      options.serverSettingsService?.getSetting("instructionRestoration"),
    readInstructionHistory,
    getCacheMissBillingSettings: () =>
      options.serverSettingsService?.getSetting("cacheMissBilling"),
    agentSessionsWithoutMcp: () =>
      options.serverSettingsService?.getSetting("agentSessionsWithoutMcp"),
    getClaudeSteerBackgroundBashSettings: () =>
      options.serverSettingsService?.getSetting("claudeSteerBackgroundBash"),
  });
}
