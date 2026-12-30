import type {
  AgentContextHints,
  CacheMissBillingRecord,
  CacheMissBillingSettings,
  BrowserSettingsBackupResponse,
  BrowserSettingsBackupValues,
  ClaudeAdditionalModelSelection,
  ClaudeSteerBackgroundBashSettings,
  ClientDefaults,
  ComposerSteerTakes,
  CodexCyberAccessProgram,
  CodexPlanToolMode,
  CodexReasoningSummary,
  HostAwakeMode,
  HostAwakeStatus,
  HostIdentity,
  LaunchModelNames,
  NewSessionDefaults,
  ProjectBossSettings,
  ProjectQueueReadinessCommand,
  PromptCacheKeepaliveSettings,
  LongContextEffortWarningSettings,
  EffortLevel,
  GatewayService,
  GatewayServiceExportPaths,
} from "@yep-anywhere/shared";
import type { MediaGallerySettings } from "@yep-anywhere/shared/media-gallery";
import type { FileAccessInfo, FileAccessSettings } from "./fileAccess";
import { fetchJSON } from "./sourceApiFetch";

/** Server-wide settings that persist across restarts */
export interface ServerSettings {
  steeringModes?: import("@yep-anywhere/shared").SteeringModeSettings;
  issueAssociations?: import("@yep-anywhere/shared").IssueSettings;
  mediaGallery?: MediaGallerySettings;
  /** Opt-in project upload monitoring; absent means disabled. */
  rendez?: {
    enabled: boolean;
    projects: Record<string, boolean>;
    windowMs?: number;
    maxPerWindow?: number;
    /** Absent means "auto". */
    delivery?: import("@yep-anywhere/shared").RendezDelivery;
  };
  /** Where new YA-owned project state is written. */
  projectDirectoryStorage?: "app-data" | "project";
  /** Whether new live tool-result images receive durable copies. */
  toolResultMediaPreservation?: "on-demand" | "preserve";
  /** Whether clients should register the service worker */
  serviceWorkerEnabled: boolean;
  /** Whether remote SRP resume sessions should be persisted to disk */
  persistRemoteSessionsToDisk: boolean;
  /** Whether the server is requesting browser clients to upload diagnostic logs */
  clientLogCollectionRequested?: boolean;
  /** Whether approve/deny decisions are written to the server audit log */
  approvalAuditLogEnabled?: boolean;
  /** Whether unsandboxed superuser sessions get an in-memory API token */
  agentServerAccessEnabled?: boolean;
  agentApiEnabled?: boolean;
  /** Absent before the agent-api-command-guide capability. */
  agentApiCommandGuideEnabled?: boolean;
  /** Absent from servers that cannot withhold MCP servers. */
  agentSessionsWithoutMcp?: boolean;
  agentApiManagementEnabled?: boolean;
  /** Whether users may create public read-only share links */
  publicSharesEnabled?: boolean;
  /** Whether limited users exist beside the superuser (topics/limited-users.md) */
  limitedUsersEnabled?: boolean;
  limitedUserInstructions?: import("@yep-anywhere/shared").LimitedUserInstructions;
  /** Whether experimental live Source Control filesystem monitoring is enabled. */
  liveWorktreeMonitoringEnabled?: boolean;
  /** Whether captured source-review submissions and outcomes are enabled */
  sourceReviewSubmissionsEnabled?: boolean;
  /** Completed assistant turns that may ingest one submission response */
  sourceReviewResponseTurns?: number;
  /** Whether Agents may sample same-user provider processes on this host. */
  hostProcessObservabilityEnabled?: boolean;
  /** Base URL for the hosted YA client */
  yaClientBaseUrl?: string | null;
  /** Optional visual marker identifying the connected YA host. */
  hostIdentity?: HostIdentity;
  /** Process-lifetime operating-system idle-sleep assertion mode. */
  hostAwakeMode?: HostAwakeMode;
  /** Battery level at or below which the host-awake assertion is released. */
  hostAwakeBatteryFloorPercent?: number;
  /** @deprecated Use yaClientBaseUrl. */
  publicShareViewerBaseUrl?: string | null;
  /** SSH host aliases for ChromeOS device bridge targets */
  chromeOsHosts?: string[];
  /** Allowed hostnames for host/origin validation. "*" = allow all, comma-separated = specific hosts. */
  allowedHosts?: string;
  /** Which local path prefixes the HTTP file doors may read. Undefined = secure defaults. */
  fileAccess?: FileAccessSettings;
  /** Free-form instructions appended to the system prompt for all sessions */
  globalInstructions?: string;
  /** Optional additive context hints composed with global instructions */
  agentContextHints?: AgentContextHints;
  /**
   * Configured model-serving endpoints. The default entry is mirrored by the
   * single-gateway settings below, which older clients still read and write.
   */
  gatewayServices?: GatewayService[];
  /** Which entry Claude Gateway treats as its default service. */
  defaultGatewayServiceId?: string;
  /** Whether the configured services are also published for the provider CLIs. */
  gatewayServiceExportEnabled?: boolean;
  /**
   * Whether YA asks each endpoint which thinking efforts it accepts and offers
   * what it answers. Default on; ticked levels still win.
   */
  gatewayServiceEffortDetection?: boolean;
  /** Server-reported export locations; read-only, used to show exact commands. */
  gatewayServiceExportPaths?: GatewayServiceExportPaths;
  /** Anthropic-compatible endpoint for the isolated Claude Gateway provider */
  claudeGatewayUrl?: string;
  /** Optional shell line that starts a loopback Claude Gateway on demand */
  claudeGatewayStartCommand?: string;
  /** Whether Claude Gateway launches deny Claude Code's Agent tool */
  claudeGatewayDisableAgent?: boolean;
  /** Whether Claude Gateway launches remove Claude Code's plan-mode tools */
  claudeGatewayDisablePlanMode?: boolean;
  /** YA launch override for supported providers' subagent nesting depth. */
  subagentMaxDepth?: number | null;
  /** Ollama server URL for claude-ollama provider */
  ollamaUrl?: string;
  /** Custom system prompt for Ollama provider */
  ollamaSystemPrompt?: string;
  /** Whether to use the full Claude system prompt for Ollama */
  ollamaUseFullSystemPrompt?: boolean;
  /** Whether Grok Build may receive the server's XAI_API_KEY */
  grokBuildUseXaiApiKey?: boolean;
  /** Exact previous/custom Claude model ids opted into provider catalogs. */
  claudeAdditionalModels?: ClaudeAdditionalModelSelection[];
  /**
   * Claude Code launch-time percentage override for its own auto-compaction
   * window. Absent leaves Claude's environment/default unchanged.
   */
  claudeAutoCompactPercentOverride?: number;
  /** Foreground Bash commands Claude may make resumable when a steer arrives. */
  claudeSteerBackgroundBash?: ClaudeSteerBackgroundBashSettings;
  /** Whether the device bridge (emulator/device streaming) feature is enabled */
  deviceBridgeEnabled?: boolean;
  /** Defaults applied when opening the new session form */
  newSessionDefaults?: NewSessionDefaults;
  /** Boss sessions; absent before the operator turns them on. */
  projectBoss?: ProjectBossSettings;
  /** Short model names a launch through the API may use. */
  launchModelNames?: LaunchModelNames;
  /** Provider-scoped prompt-cache keepalive settings */
  promptCacheKeepalive?: PromptCacheKeepaliveSettings;
  /**
   * After compaction, optionally inject a hidden continuation turn.
   * Absent on older servers; default off.
   */
  instructionRestoration?: import("@yep-anywhere/shared").InstructionRestorationSettings;
  /**
   * Warn before a mid-session effort change on a long-context session and
   * offer a fork instead. Absent on older servers, which then never warn.
   */
  longContextEffortWarning?: LongContextEffortWarningSettings;
  /** Usage-accounting monitor for suspected prompt-cache billing misses */
  cacheMissBilling?: CacheMissBillingSettings;
  /** Browser-client defaults used when local storage has no explicit value */
  clientDefaults?: ClientDefaults;
  /** Server-routed speech audio retention policy */
  speechAudioRetention?: {
    enabled: boolean;
    maxAgeDays: number;
    maxBytes: number;
  };
  /** Local STT backends enabled from Speech settings; unioned with env. */
  speechVoiceBackends?: string[];
  /** Whether lifecycle webhook delivery is enabled */
  lifecycleWebhooksEnabled?: boolean;
  /** External webhook URL that receives lifecycle events */
  lifecycleWebhookUrl?: string;
  /** Optional bearer token used for lifecycle webhook delivery */
  lifecycleWebhookToken?: string;
  /** When true, include dryRun=true in lifecycle webhook payloads */
  lifecycleWebhookDryRun?: boolean;
  /** Reasoning-summary mode applied when Codex app-server sessions start. */
  codexReasoningSummary?: CodexReasoningSummary;
  /** Stored Codex plan-tool override; null clears it to the startup fallback. */
  codexPlanToolMode?: CodexPlanToolMode | null;
  /**
   * Cyber access program requested on each Codex turn; null clears it to the
   * startup fallback, which sends nothing and keeps Codex's own choice.
   */
  codexCyberAccessProgram?: CodexCyberAccessProgram | null;
  /** How the server handles Codex CLI updates */
  codexUpdatePolicy?: "auto" | "notify" | "off";
  /** Minimum Codex version whose required-update dialog was dismissed. */
  codexRequiredUpdateDismissed?: string | null;
  /** Keep eligible local Linux Codex runtimes across YA server reloads. */
  codexReloadSafeSessions?: boolean;
  /** Host MCP App views from Codex tool calls (topics/mcp-apps.md). */
  mcpAppViews?: boolean;
  /** Best-effort idle provider reap grace in hours; negative disables it. */
  idleReapHours?: number;
  idleReapAtCacheExpiry?: boolean;
  /** Max seconds between consecutive queued turns to join at delivery. */
  deferredJoinWindowSeconds?: number;
  /** Whether delivered queued turns receive compose-time staleness anchors. */
  composeAnchorsEnabled?: boolean;
  /** Absolute [sent <ISO>] compose-time markers on delivered user turns. */
  turnTimestamps?: "off" | "before" | "after";
  /** Queued input that a composer Steer takes with it; null restores the default. */
  composerSteerTakes?: ComposerSteerTakes | null;
  /** Whether queued messages steered together go as one turn; default false. */
  combineSteeredMessages?: boolean;
  /** Seconds Project Queue waits after whole-project idle before promotion. */
  projectQueueQuietSeconds?: number;
  /** Seconds of session inactivity that end one /clearloop iteration. */
  clearloopInactivitySeconds?: number;
  /** Optional server-wide executable gate; null disables it. */
  projectQueueReadinessCheck?: ProjectQueueReadinessCommand | null;
}

export const serverSettingsApi = {
  getServerSettings: () => fetchJSON<{ settings: ServerSettings }>("/settings"),
  previewInstructionRestoration: (
    settings: import("@yep-anywhere/shared").InstructionRestorationSettings,
  ) =>
    fetchJSON<{ prefix: string; matches: string[]; truncated: boolean }>(
      "/settings/instruction-restoration/preview",
      { method: "POST", body: JSON.stringify(settings) },
    ),

  /** Gated by `RENDEZ_PROJECT_STATUS_CAPABILITY`. */
  getRendezStatus: () =>
    fetchJSON<{ watching: string[] }>("/settings/rendez/status"),

  getHostAwakeStatus: (forceRefresh = false) =>
    fetchJSON<{ status: HostAwakeStatus }>(
      `/settings/host-awake/status${forceRefresh ? "?refresh=1" : ""}`,
    ),

  updateServerSettings: (settings: Partial<ServerSettings>) =>
    fetchJSON<{ settings: ServerSettings }>("/settings", {
      method: "PUT",
      body: JSON.stringify(
        settings,
        // Preserve explicit clears for optional settings. The server treats null
        // and empty string as "clear this value", but plain JSON drops undefined keys.
        (_key, value) => (value === undefined ? null : value),
      ),
    }),

  getBrowserSettingsBackup: () =>
    fetchJSON<BrowserSettingsBackupResponse>("/settings/browser-backup"),

  saveBrowserSettingsBackup: (input: {
    version: number;
    values: BrowserSettingsBackupValues;
  }) =>
    fetchJSON<BrowserSettingsBackupResponse>("/settings/browser-backup", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  // Read-only file-access info (env-pin state + resolved hint paths)
  getFileAccessInfo: () => fetchJSON<FileAccessInfo>("/settings/file-access"),

  getCacheMissBillingEvents: (limit = 200) =>
    fetchJSON<{ events: CacheMissBillingRecord[] }>(
      `/settings/cache-miss-billing/events?limit=${encodeURIComponent(
        String(limit),
      )}&includeExpectedExpiry=1`,
    ),

  /** Ask one model-serving endpoint which thinking efforts it accepts. */
  detectGatewayServiceEffort: (url: string, apiKey?: string) =>
    fetchJSON<
      | {
          detected: true;
          modelId: string;
          levels: EffortLevel[];
          noThinking: boolean;
          /** Present only when the endpoint named the level it applies by
              default, which its chat template states and its request schema
              does not. */
          defaultLevel?: EffortLevel;
        }
      | { detected: false; reason: "unreachable" | "no-models" | "undescribed" }
    >("/settings/gateway-services/effort", {
      method: "POST",
      body: JSON.stringify({ url, apiKey }),
    }),
};
