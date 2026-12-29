import type { AgentApiReach } from "../agent-api/command-instructions.js";
import type { AgentServerAccess } from "../auth/AgentServerTokens.js";
import type { SessionTokenUsageRecord } from "../auth/SessionTokenUsageRecorder.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { NotificationService } from "../notifications/index.js";
import type { ProjectDisplayNameResolver } from "../projects/paths.js";
import type {
  AgentProvider,
  ProviderSessionSource,
} from "../sdk/providers/types.js";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import type { DirtyFileEditorService } from "../services/DirtyFileEditorService.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import type { HarnessRelationshipObserver } from "../sessions/NestedHarnessRelationshipService.js";
import type { CreationAttachments } from "../sessions/creation-attachments.js";
import type {
  GetSessionSummaryOptions,
  RecoveredSessionLaunchSettings,
} from "../sessions/types.js";
import type { EventBus } from "../watcher/EventBus.js";
import type { Process } from "./Process.js";
import type { ReadSessionProvider } from "./SessionActivationCoordinator.js";
import type { InstructionLaunchDeps } from "./instruction-launch-options.js";
import type { SessionSummary } from "./types.js";
import type {
  CacheMissBillingSettings,
  ClaudeSteerBackgroundBashSettings,
  ProviderName,
  SlashCommand,
  UrlProjectId,
} from "@yep-anywhere/shared";

export interface PromptCacheKeepaliveSettings {
  enabled: boolean;
  inactivityMinutes: number;
}

export type OnSuccessfulProviderSessionCallback = (
  sessionId: string,
  provider: ProviderName,
) => Promise<void>;

/** Optional callback to fetch authoritative session summary for reconciliation */
export type OnSessionSummaryCallback = (
  sessionId: string,
  projectId: UrlProjectId,
  options?: GetSessionSummaryOptions,
) => Promise<SessionSummary | null>;

export type RecoverSessionLaunchSettingsCallback = (
  sessionId: string,
  projectId: UrlProjectId,
  provider: ProviderName | undefined,
) => Promise<RecoveredSessionLaunchSettings | null | undefined>;

export interface SupervisorOptions extends InstructionLaunchDeps {
  getLimitedUserInstructions?: (
    username: string,
  ) => import("@yep-anywhere/shared").ResolvedLimitedUserInstructions;
  /** Agent provider interface; null disables registry-backed provider discovery. */
  provider?: AgentProvider | null;
  idleTimeoutMs?: number;
  getIdleReapAtCacheExpiry?: () => boolean;
  /** Names a process's project; defaults to the path's name. */
  projectDisplayName?: ProjectDisplayNameResolver;
  /** Default permission mode for new sessions */
  defaultPermissionMode?: PermissionMode;
  /** EventBus for emitting session status changes */
  eventBus?: EventBus;
  /** Maximum concurrent workers. 0 = unlimited (default for backward compat) */
  maxWorkers?: number;
  /** Idle threshold in milliseconds for preemption. Workers idle longer than this can be preempted. */
  idlePreemptThresholdMs?: number;
  /** Maximum queue size. 0 = unlimited (default) */
  maxQueueSize?: number;
  /** Persist install-wide provider use before a live process is registered. */
  onSuccessfulProviderSession?: OnSuccessfulProviderSessionCallback;
  /** Child environment derived from a canonical session id. */
  getSessionChildEnv?: (sessionId: string) => Record<string, string>;
  /**
   * Mint an operator API token for one launch, or nothing while the setting
   * is off. Called only for unsandboxed local launches.
   */
  mintAgentServerAccess?: () => AgentServerAccess | undefined;
  getAgentApiAccess?: () =>
    | {
        serverId: string;
        management?: boolean;
        peerAccess?: boolean;
        peerGrantId?: string;
        commandGuide?: boolean;
        read: import("../core-api/read-port.js").ApiReadPort;
      }
    | undefined;
  /** Callback invoked when a process observes a model's real context window. */
  onContextWindowObserved?: (
    model: string,
    contextWindow: number,
    provider: ProviderName,
  ) => void;
  /**
   * Called after a process joins or leaves the live inventory. Consumers that
   * track "is anything still using X" — gateway service auto-stop, for one —
   * recompute from the current process list here rather than polling.
   */
  onProcessInventoryChanged?: () => void;
  /** Callback to fetch session summary for initial metadata reconciliation */
  onSessionSummary?: OnSessionSummaryCallback;
  readSessionSummaryForResume?: ReadSessionProvider;
  /** Best-effort transcript recovery for sessions without a launch snapshot. */
  recoverSessionLaunchSettings?: RecoverSessionLaunchSettingsCallback;
  /** Resolve native I/O once; settings, routing and lineage keep the public id. */
  resolveNativeSessionSource?: (
    sessionId: string,
    projectPath: string,
    provider: ProviderName,
  ) => Promise<ProviderSessionSource>;
  /** Callback to read the current provider-scoped prompt-cache keepalive setting. */
  getPromptCacheKeepaliveSettings?: (
    provider: ProviderName,
  ) => PromptCacheKeepaliveSettings | undefined;
  /** Optional runtime-owned message action after compaction settles safely. */
  postCompactAction?: (process: Process) => UserMessage | undefined;
  /** What this server adds to a session's input, and when it is owed again. */
  sessionInput?: SessionInputPreparation;
  /** Callback to read live cache-miss billing monitor settings. */
  getCacheMissBillingSettings?: () => CacheMissBillingSettings | undefined;
  /**
   * Append a settled provider token charge to the per-user usage ledger.
   * Absent on a server built without the ledger, which then records no tokens.
   */
  recordTokenUsage?: (record: SessionTokenUsageRecord) => void;
  /** Current install-wide Claude Bash re-foregrounding policy. */
  getClaudeSteerBackgroundBashSettings?: () =>
    | ClaudeSteerBackgroundBashSettings
    | undefined;
  /** Whether agent-created sessions start without MCP; absent means yes. */
  agentSessionsWithoutMcp?: () => boolean | undefined;
  /** Maximum time to wait for a graceful provider interrupt before hard abort. */
  interruptTimeoutMs?: number;
  /** Optional private router connection for manually pinned native sessions. */
  agentAuthRouter?: AgentAuthRouter;
  /** Metadata service used to hide/archive server-owned helper forks. */
  sessionMetadataService?: SessionMetadataService;
  creationAttachments?: CreationAttachments;
  /** Read-state service updated when a synthetic done boundary commits. */
  notificationService?: NotificationService;
  /** Durable store for long-lived patient queued messages. */
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  /** Durable store for image-bearing tool results. */
  toolResultMediaStore?: ToolResultMediaStore;
  /** Tracks the last YA session to mutate each still-dirty project file. */
  dirtyFileEditorService?: DirtyFileEditorService;
  harnessRelationships?: HarnessRelationshipObserver;
}

/** Implemented by ProjectBossService. */
export interface SessionInputPreparation {
  prepareInput(
    sessionId: string,
    projectId: UrlProjectId,
    message: UserMessage,
    commands: readonly SlashCommand[] | null | undefined,
    apiReach: () => AgentApiReach,
  ): UserMessage;
  /** The provider read a message holding this note, or never will. */
  noteSettled(sessionId: string, note: string, read: boolean): void;
  compacted(sessionId: string): void;
  cacheRefreshed?(sessionId: string): void;
}
