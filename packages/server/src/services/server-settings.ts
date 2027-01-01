import type {
  AgentContextHints,
  ArtifactViewerConfig,
  CacheMissBillingSettings,
  ClaudeAdditionalModelSelection,
  ClaudeSteerBackgroundBashSettings,
  ClientDefaults,
  ComposerSteerTakes,
  CodexCyberAccessProgram,
  CodexPlanToolMode,
  CodexReasoningSummary,
  GatewayService,
  GatewayServiceExportPaths,
  HostIdentity,
  HostAwakeMode,
  InstructionRestorationSettings,
  LongContextEffortWarningSettings,
  LaunchModelNames,
  NewSessionDefaults,
  ProjectBossSettings,
  PromptCacheKeepaliveSettings,
  ProjectQueueReadinessCommand,
  SubagentMaxDepth,
  TimedAccessSettings,
} from "@yep-anywhere/shared";
import type { MediaGallerySettings } from "@yep-anywhere/shared/media-gallery";
import type { FileAccessSettings } from "../middleware/file-access.js";
import type { RendezSettings } from "./rendez-settings.js";

export interface SpeechAudioRetentionSettings {
  /** Whether YA persists server-routed speech audio and sidecar metadata. */
  enabled: boolean;
  /** Prune retained speech audio older than this many days. */
  maxAgeDays: number;
  /** Prune oldest retained speech audio when the store exceeds this many bytes. */
  maxBytes: number;
}

const PROJECT_DIRECTORY_STORAGE_VALUES = ["app-data", "project"] as const;
export type ProjectDirectoryStorage =
  (typeof PROJECT_DIRECTORY_STORAGE_VALUES)[number];

const TOOL_RESULT_MEDIA_PRESERVATION_VALUES = [
  "on-demand",
  "preserve",
] as const;
type ToolResultMediaPreservation =
  (typeof TOOL_RESULT_MEDIA_PRESERVATION_VALUES)[number];

/** Server-wide settings */
export interface ServerSettings {
  cliInstallations?: import("@yep-anywhere/shared/provider-cli-installations").CliInstallationSelections;
  steeringModes?: import("@yep-anywhere/shared").SteeringModeSettings;
  computerControl?: import("../machine-control/legacy-retirement.js").LegacyComputerSettings;
  /** Experimental issue discovery; absent means disabled, viewed scope. */
  issueAssociations?: import("@yep-anywhere/shared").IssueSettings;
  mediaGallery?: MediaGallerySettings;
  artifactViewer?: ArtifactViewerConfig;
  /** Opt-in project file delivery, independently overridable by project path. */
  rendez?: RendezSettings;
  /** Where YA writes new project-scoped state. */
  projectDirectoryStorage: ProjectDirectoryStorage;
  /** Whether new live tool-result images receive durable YA-owned copies. */
  toolResultMediaPreservation: ToolResultMediaPreservation;
  /** Whether clients should register the service worker (for push notifications) */
  serviceWorkerEnabled: boolean;
  /** Whether remote SRP resume sessions survive restarts (default: true). */
  persistRemoteSessionsToDisk: boolean;
  /** Whether the server is requesting browser clients to upload diagnostic logs */
  clientLogCollectionRequested: boolean;
  /** Whether approve/deny decisions are written to logs/approval-decisions.jsonl */
  approvalAuditLogEnabled: boolean;
  /**
   * Whether unsandboxed superuser agent sessions receive an in-memory API
   * token (AGENT_SERVER_TOKEN). Default off
   * (topics/agent-session-access.md § Operator API token).
   */
  agentServerAccessEnabled: boolean;
  /** Explicit discovery and read-only v0 access for eligible local launches. */
  agentApiEnabled: boolean;
  /** Beneath agentApiEnabled: introduce `ya-v0` rather than HTTP requests. */
  agentApiCommandGuideEnabled: boolean;
  /** Explicit native session command authority for future eligible API launches. */
  agentApiManagementEnabled: boolean;
  /**
   * v0 Schedules beneath agentApiManagementEnabled: effective only while that
   * is also on, so the default true leaves scheduling off until management is.
   */
  agentApiSchedulingEnabled: boolean;
  /**
   * Start Claude sessions an agent or script creates without MCP servers and
   * claude.ai connectors. Default true.
   */
  agentSessionsWithoutMcp: boolean;
  /** Whether users may create public read-only share links */
  publicSharesEnabled: boolean;
  /**
   * Whether limited users exist as a second class of principal beside the
   * superuser. Default off (topics/limited-users.md § Delivery v1).
   */
  limitedUsersEnabled?: boolean;
  limitedUserInstructions?: import("@yep-anywhere/shared").LimitedUserInstructions;
  /** Roll stale Linux provider hosts after retained workers reattach. */
  providerHostAutoRollover: boolean;
  /** Whether experimental live Source Control filesystem monitoring is enabled. */
  liveWorktreeMonitoringEnabled: boolean;
  /** Whether captured source-review submissions and outcomes are enabled. */
  sourceReviewSubmissionsEnabled?: boolean;
  /** Completed assistant turns that may ingest one submission response. */
  sourceReviewResponseTurns?: number;
  /** Whether Agents may sample same-user provider processes on this host. */
  hostProcessObservabilityEnabled: boolean;
  /** Base URL for the hosted YA client; remote login/share routes are appended */
  yaClientBaseUrl?: string;
  /** Optional visual marker identifying this YA host in connected clients. */
  hostIdentity?: HostIdentity;
  /** Process-lifetime operating-system idle-sleep assertion mode. */
  hostAwakeMode: HostAwakeMode;
  /** Battery percentage at or below which YA releases its sleep assertion. */
  hostAwakeBatteryFloorPercent: number;
  /** @deprecated Use yaClientBaseUrl. Kept to migrate older settings files. */
  publicShareViewerBaseUrl?: string;
  /** SSH host aliases for ChromeOS device-bridge targets */
  chromeOsHosts?: string[];
  /** Allowed hostnames for host/origin validation. "*" = allow all, comma-separated = specific hosts. */
  allowedHosts?: string;
  /**
   * Which local path prefixes the HTTP file doors (media + project-files routes)
   * may read. Undefined = secure defaults (projects/uploads/temp on, home off,
   * no custom). Ignored when ALLOWED_FILE_PATHS/ALLOWED_IMAGE_PATHS is set.
   * See docs/tactical/018-file-access-scoping.md.
   */
  fileAccess?: FileAccessSettings;
  /** Free-form instructions appended to the system prompt for all sessions */
  globalInstructions?: string;
  /** Optional client-context hints composed additively with global instructions */
  agentContextHints?: AgentContextHints;
  /** Whether authenticated external session-wake turns are enabled by default. */
  wakeTurnsEnabled?: boolean;
  /**
   * Configured model-serving endpoints. Claude Gateway reads every enabled
   * entry; CodexOSS reads those that opt in. The default entry mirrors the
   * legacy single-gateway keys below.
   */
  gatewayServices?: GatewayService[];
  /** Which entry Claude Gateway treats as its default service. */
  defaultGatewayServiceId?: string;
  /**
   * Whether YA writes the configured services out for the provider CLIs, so
   * the same models are selectable from a plain terminal session. Default off.
   */
  gatewayServiceExportEnabled?: boolean;
  /**
   * Whether YA asks each configured endpoint which thinking efforts it accepts
   * and offers what it answers. Default on: an endpoint that can describe
   * itself should not need its levels typed in by hand. An entry stating its
   * own levels is never asked, and its levels still win.
   */
  gatewayServiceEffortDetection?: boolean;
  /**
   * Where that export writes. Reported by `GET /api/settings` so the client
   * can state exact commands; resolved from the server environment and never
   * accepted from a client.
   */
  gatewayServiceExportPaths?: GatewayServiceExportPaths;
  /** Anthropic-compatible endpoint for the isolated claude-gateway provider */
  claudeGatewayUrl?: string;
  /** Optional shell line that starts a loopback Claude Gateway on demand. */
  claudeGatewayStartCommand?: string;
  /** Whether Claude Gateway launches deny Claude Code's Agent tool. */
  claudeGatewayDisableAgent: boolean;
  /** Whether Claude Gateway launches remove Claude Code's plan-mode tools. */
  claudeGatewayDisablePlanMode: boolean;
  /** YA launch override for supported providers' native subagent nesting. */
  subagentMaxDepth: SubagentMaxDepth;
  /** Ollama server URL for claude-ollama provider (default: http://localhost:11434) */
  ollamaUrl?: string;
  /** Custom system prompt for Ollama provider (overrides the default minimal prompt) */
  ollamaSystemPrompt?: string;
  /** Whether to use the full Claude system prompt for Ollama (for large-context models like Qwen3) */
  ollamaUseFullSystemPrompt?: boolean;
  /** Whether Grok Build may receive the scrubbed ambient XAI_API_KEY. */
  grokBuildUseXaiApiKey?: boolean;
  /** Exact previous/custom Claude model ids opted into provider catalogs. */
  claudeAdditionalModels?: ClaudeAdditionalModelSelection[];
  /**
   * Claude Code launch-time override for the percentage of its own
   * auto-compaction window. Absent leaves Claude's environment unchanged.
   */
  claudeAutoCompactPercentOverride?: number;
  /** Foreground Bash commands Claude may make resumable when a steer arrives. */
  claudeSteerBackgroundBash: ClaudeSteerBackgroundBashSettings;
  /** Whether the device bridge (emulator/device streaming) feature is enabled */
  deviceBridgeEnabled?: boolean;
  /** Whether eligible launches advertise installed Machine Control by default. */
  machineControlEnabled?: boolean;
  /** Defaults applied when opening the new session form */
  newSessionDefaults?: NewSessionDefaults;
  /** Boss sessions: enablement, edited prompts and launch choices. */
  projectBoss?: ProjectBossSettings;
  /** Time-limited host accesses opened with a one-time code. */
  timedAccess?: TimedAccessSettings;
  /** Short model names a launch through the API may use. */
  launchModelNames?: LaunchModelNames;
  /** Defaults applied by browser clients when their local value is unset. */
  clientDefaults?: ClientDefaults;
  /** Server-routed speech audio retention policy. */
  speechAudioRetention: SpeechAudioRetentionSettings;
  /**
   * Local STT backends enabled from the Speech settings UI. Unioned with
   * `YEP_VOICE_BACKENDS` at startup; the env list is copied into this array
   * when missing and never removes an already-saved backend.
   */
  speechVoiceBackends: string[];
  /** Explicit Whisper device choice; absent preserves WHISPER_DEVICE. */
  speechWhisperGpu?: boolean;
  /** Per-provider prompt-cache keepalive policy and cadence. */
  promptCacheKeepalive?: PromptCacheKeepaliveSettings;
  /**
   * After compaction settles, optionally inject a hidden continuation turn.
   * Default off. Per-provider because some harnesses already continue from
   * their own compact summary.
   */
  instructionRestoration?: InstructionRestorationSettings;
  /**
   * Warn before a mid-session effort change on a long-context session and
   * offer a fork instead. Per-provider; default on for Claude and Codex.
   */
  longContextEffortWarning?: LongContextEffortWarningSettings;
  /** Usage-accounting monitor for suspected prompt-cache billing misses. */
  cacheMissBilling?: CacheMissBillingSettings;
  /** Whether lifecycle webhook delivery is enabled */
  lifecycleWebhooksEnabled?: boolean;
  /** External webhook URL that receives lifecycle events */
  lifecycleWebhookUrl?: string;
  /** Optional bearer token used for lifecycle webhook delivery */
  lifecycleWebhookToken?: string;
  /** When true, include dryRun=true in lifecycle webhook payloads */
  lifecycleWebhookDryRun?: boolean;
  /** Reasoning-summary mode applied when Codex app-server sessions start. */
  codexReasoningSummary: CodexReasoningSummary;
  /** Stored Codex plan-tool override; absent inherits the startup fallback. */
  codexPlanToolMode?: CodexPlanToolMode;
  /**
   * Stored Codex cyber access program requested per turn; absent inherits the
   * startup fallback, which omits the field and keeps Codex's own choice.
   */
  codexCyberAccessProgram?: CodexCyberAccessProgram;
  /**
   * How the server handles Codex CLI updates:
   * - "auto": update at startup when an update is available and YA can run
   *   the installation's updater (npm or standalone; best effort, logs only).
   * - "notify": report updates in Providers settings; a dialog appears only
   *   when the installed CLI is below YA's declared minimum version.
   * - "off": never show the dialog.
   */
  codexUpdatePolicy?: "auto" | "notify" | "off";
  /**
   * Minimum supported Codex version whose required-update dialog the host
   * administrator dismissed; a higher declared minimum shows it again.
   */
  codexRequiredUpdateDismissed?: string;
  /** Keep eligible local Linux Codex runtimes across YA server reloads. */
  codexReloadSafeSessions: boolean;
  /**
   * Host MCP App views (`topics/mcp-apps.md`): declare the UI extension to
   * MCP servers of newly started Codex sessions and serve their views.
   */
  mcpAppViews: boolean;
  /** Best-effort idle provider reap grace in hours; negative disables it. */
  idleReapHours?: number;
  idleReapAtCacheExpiry?: boolean;
  /**
   * Max seconds between consecutive compose times for queued-while-busy turns
   * to join into one `--------`-joined provider turn at a delivery boundary.
   * 0 = never join (the vanilla default). Unset falls back to env
   * `YEP_DEFERRED_JOIN_WINDOW_S` (topics/compose-time-context-anchors.md).
   */
  deferredJoinWindowSeconds?: number;
  /**
   * Prepend `(Ns ago)` / `(Ms later)` compose-time staleness anchors to
   * delivered queued turns. Unset falls back to env `YEP_COMPOSE_ANCHORS`.
   */
  composeAnchorsEnabled?: boolean;
  /**
   * Absolute `[sent <ISO>]` compose-time markers on provider-bound user
   * turns, before or after the text. Unset falls back to env
   * `YEP_TURN_TIMESTAMPS` (topics/compose-time-context-anchors.md).
   */
  turnTimestamps?: "off" | "before" | "after";
  /**
   * Queued input that a Steer from the composer takes with it. Unset follows
   * `deferredJoinWindowSeconds` (topics/queued-messages.md § Steering queued messages).
   */
  composerSteerTakes?: ComposerSteerTakes;
  /** Whether queued messages steered together go as one turn. Default false. */
  combineSteeredMessages?: boolean;
  /**
   * Seconds the whole-project idle predicate must remain clear before Project
   * Queue promotes one item. Range 0-300, default 30.
   */
  projectQueueQuietSeconds?: number;
  /**
   * Seconds without a user send or provider progress that end one
   * `/clearloop` iteration. Range 10-3600, default 60.
   */
  clearloopInactivitySeconds?: number;
  /** Optional server-wide executable gate; null disables it. */
  projectQueueReadinessCheck?: ProjectQueueReadinessCommand | null;
}
