import {
  assertStoppedResume,
  processWorkerLaunchQueue,
  RetryableSessionLaunchError,
  resumeColdWorker,
  settleProviderStart,
} from "./session-worker-launches.js";
import { validateRouterLaunchSelection } from "../services/router-launch-selection.js";
import { resolveProviderLaunchModel } from "./providerLaunchModel.js";
import {
  instructionLaunchOptions,
  type InstructionLaunchDeps,
} from "./instruction-launch-options.js";
import { assertProviderSupported } from "../sdk/providers/unsupported-provider.js";
import type { AuthorizeSessionCreation } from "../sessions/session-creation-authority.js";
import type { CreationAttachments } from "../sessions/creation-attachments.js";
import { observeAntigravitySummaries } from "../sessions/antigravity-summary-observation.js";
import {
  type AgentAuthRouter,
  RouterRefusedBeforeProvider,
  RouterUnavailable,
} from "../services/AgentAuthRouter.js";
import {
  IdleWorkerReclaimer,
  longestIdleWorker,
} from "./idle-worker-reclaim.js";
import { DrainingHostTransition } from "./draining-host-transition.js";
import { whilePreparingInput } from "./input-preparation.js";
import { queueProcessMessage } from "./queue-process-message.js";
import {
  creationAdmissionTier,
  launchAdmissionTier,
} from "./launch-admission-tier.js";
import {
  assertSavedProviderLaunch,
  assertSavedProviderReady,
  prepareProviderSessionSandbox,
  resolveSavedCreationNamespace,
  recordKnownProviderRefusal,
  reserveLocalMemory,
} from "./provider-launch-admission.js";
import { randomUUID } from "node:crypto";
import {
  boundProcessIdentity,
  creationProcessIdentity,
} from "../sessions/creation-process-identity.js";
import {
  StaleCreationAttempt,
  SessionCreationConflict,
  SessionCreationCapacityError,
  type CreationContext,
  type CreationAttemptFence,
  type SavedSessionCreation,
} from "../sessions/SessionCreationStore.js";
import {
  isProviderRuntimeHostAvailable,
  assertHostedCreationSupport,
  listHostedProviderRuntimes,
  ProviderHostOutdated,
} from "../sdk/providers/provider-runtime-host.js";
import {
  parseCreationRuntimeIdentity,
  sameCreationRuntimeIdentity,
} from "../sdk/providers/creation-runtime-identity.js";
import { snapshotCreationLaunch } from "../sessions/session-creation-launch.js";
import { snapshotCreationInput } from "../sessions/session-creation-input.js";
import { readFile } from "node:fs/promises";
import {
  DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES,
  type ClaudeSteerBackgroundBashSettings,
  type PromptSuggestionMode,
  type ProviderName,
  type ProviderRuntimeStatus,
  type RecapMode,
  type SyntheticSessionBoundaryCommand,
  type UrlProjectId,
  isYaSessionId,
  parseNativeSessionId,
  nativeSessionRef,
  readGoalDetails,
} from "@yep-anywhere/shared";
import { RETIRED_COMPUTER_CONTROL_ERROR } from "../machine-control/legacy-retirement.js";
import type { ClaudeGoalSnapshot } from "../sdk/providers/claude-goal.js";
import { DEFAULT_IDLE_TIMEOUT_MS } from "../defaults.js";
import { getLogger } from "../logging/logger.js";
import type {
  EffectiveSessionLaunchSettingsValue,
  SessionMetadataService,
} from "../metadata/index.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { NotificationService } from "../notifications/index.js";
import {
  getProjectName,
  type ProjectDisplayNameResolver,
} from "../projects/paths.js";
import {
  getSessionSandboxSettingsError,
  openClaudeSandboxTranscriptDirectory,
  type PrepareSessionSandboxOptions,
} from "../session-sandbox.js";
import { getProvider } from "../sdk/providers/index.js";
import { SessionTokenUsageRecorder } from "../auth/SessionTokenUsageRecorder.js";
import { CacheMissBillingMonitor } from "../services/CacheMissBillingMonitor.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import { SessionViewRegistry } from "../services/SessionViewRegistry.js";
import type {
  AgentProvider,
  StartSessionOptions,
  SummaryGenerationRequest,
  SummaryGenerationResult,
} from "../sdk/providers/types.js";
import {
  sessionOwnershipAfterProcess,
  sessionOwnershipFromProcess,
} from "../sessions/session-runtime-overlay.js";
import type { ResumeExemptionResult } from "../sessions/resume-exemption.js";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import type { EventBus } from "../watcher/EventBus.js";
import {
  Process,
  type ProcessConstructorOptions,
  type ManagedProcessIdentity,
} from "./Process.js";
import {
  resolveLaunchCompactPercentOverride,
  resolveNativeCompactTokenLimit,
} from "./compact-threshold.js";
import {
  SessionDoneCoordinator,
  type SessionDoneResult,
} from "./SessionDoneCoordinator.js";
import {
  SessionActivationCoordinator,
  type SessionReactivationOptions,
  canApplyThinkingConfigDynamically,
  requiresRetainedScopedRuntime,
  restartConfiguredProcess,
  thinkingConfigsEqual,
} from "./SessionActivationCoordinator.js";
import { sessionLaunchPlace } from "./session-launch-folder.js";
import type { SuccessorLaunchOverrides } from "./sessionLaunchInheritance.js";
import {
  AGENT_SERVER_TOKEN_ENV,
  type AgentServerAccess,
} from "../auth/AgentServerTokens.js";
import {
  type QueuedRequestInfo,
  type QueuedResponse,
  type SessionStartedCallback,
  WorkerQueue,
  isQueueFullError,
} from "./WorkerQueue.js";
import {
  DEFAULT_IDLE_PREEMPT_THRESHOLD_MS,
  type ProcessAbortResult,
  type ProcessInfo,
  encodeProjectId,
} from "./types.js";
import type { ModelSettings } from "./model-settings.js";
import type {
  SessionCopyResult,
  SessionCopyOptions,
} from "./session-copy-types.js";
import { SessionCompactionCoordinator } from "./SessionCompactionCoordinator.js";
import {
  SessionRecapCoordinator,
  type RecapOutcome,
} from "./SessionRecapCoordinator.js";
import { queueAfterResumeCompaction } from "./resume-compaction.js";
import {
  disableSessionAutoResume,
  requestSessionBoundaryAndAbort,
  type SessionBoundaryStopResult,
} from "./session-boundary-stop.js";
import {
  STARTUP_INCOMPLETE,
  SessionMessageRejectedError,
  type QueueFullResponse,
  type SessionLaunchOptions,
} from "./session-launch-contract.js";
import type {
  OnSessionSummaryCallback,
  OnSuccessfulProviderSessionCallback,
  PromptCacheKeepaliveSettings,
  RecoverSessionLaunchSettingsCallback,
  SessionInputPreparation,
  SupervisorOptions,
} from "./supervisor-options.js";
import { persistProcessSandboxOrAbort } from "./session-sandbox-persistence.js";
import { SessionCopyCoordinator } from "./SessionCopyCoordinator.js";
import {
  assertRouterBindingInheritable,
  inheritRouterBinding,
} from "./routed-session-copies.js";
import { AgentAccessLeases } from "./AgentAccessLeases.js";
import { PatientQueueMaintenance } from "./PatientQueueMaintenance.js";
import { ProcessEventObserver } from "./ProcessEventObserver.js";
import { ProcessInterruptCoordinator } from "./ProcessInterruptCoordinator.js";
import { StoppedProcessHistory } from "./StoppedProcessHistory.js";
import { SupervisorEventPublisher } from "./SupervisorEventPublisher.js";
import { TerminalProviderStatuses } from "./TerminalProviderStatuses.js";
import {
  consumePendingRewind,
  resolveLaunchTruncation,
} from "./pending-rewind.js";
import {
  probeLongSilentProcesses,
  terminateStaleProcesses,
} from "./silent-process-checks.js";

export type { SessionCopyResult } from "./session-copy-types.js";

export {
  SessionConfigurationConflictError,
  type SessionReactivationOptions,
  type SessionReactivationOverrides,
} from "./SessionActivationCoordinator.js";

/** How often to check for stale processes (60 seconds) */
const STALE_CHECK_INTERVAL_MS = 60 * 1000;

const LIVENESS_PROBE_CHECK_INTERVAL_MS = 30 * 1000;

const DEFAULT_INTERRUPT_TIMEOUT_MS = 2000;

export { RetryableSessionLaunchError } from "./session-worker-launches.js";

export type { SessionDoneResult };

/** The provider environment that hands a launch its operator API token. */
function agentServerEnvironment(
  access: AgentServerAccess | undefined,
): Record<string, string> | undefined {
  return access ? { [AGENT_SERVER_TOKEN_ENV]: access.token } : undefined;
}

interface ManagedProviderLaunch {
  identity: ManagedProcessIdentity;
  authorize(): Promise<void>;
  runtime?: import("../sdk/providers/types.js").StartSessionOptions["creationRuntime"];
  sessionSandbox?: Awaited<ReturnType<typeof prepareProviderSessionSandbox>>;
}

export class Supervisor {
  private readonly instructionOptions: InstructionLaunchDeps;
  private readonly instructionSessions = new Map<
    Process,
    import("../sdk/providers/types.js").AgentSession
  >();
  private processes: Map<string, Process> = new Map();
  private sessionToProcess: Map<string, string> = new Map(); // sessionId -> processId
  /** Browser tabs' views of each session, forwarded to its live provider owner. */
  readonly sessionViews = new SessionViewRegistry((sessionId, views) =>
    this.getProcessForSession(sessionId)?.publishAgentSessionViews(views),
  );
  private readonly activationCoordinator: SessionActivationCoordinator;
  private readonly sessionDone: SessionDoneCoordinator;
  private readonly compaction: SessionCompactionCoordinator;
  private readonly recaps: SessionRecapCoordinator;
  private readonly copies: SessionCopyCoordinator;
  private readonly events: SupervisorEventPublisher;
  private readonly patientQueues: PatientQueueMaintenance;
  private readonly agentAccess: AgentAccessLeases;
  private readonly interrupts: ProcessInterruptCoordinator;
  private readonly observer: ProcessEventObserver;
  private readonly stoppedProcesses = new StoppedProcessHistory();
  private readonly terminalStatuses = new TerminalProviderStatuses();
  /**
   * Sessions we've ever owned, for orphan detection. Semantic: one session ID
   * per session owned since process start, reset on restart.
   */
  private everOwnedSessions: Set<string> = new Set();
  private provider: AgentProvider | null;
  private readonly providerDiscoveryEnabled: boolean;
  private idleTimeoutMs: number;
  private readonly projectDisplayName: ProjectDisplayNameResolver;
  private defaultPermissionMode: PermissionMode;
  private eventBus?: EventBus;
  private maxWorkers: number;
  private idlePreemptThresholdMs: number;
  private readonly idleReclaimer: IdleWorkerReclaimer;
  private readonly hostTransition: DrainingHostTransition;
  private workerQueue: WorkerQueue;
  private pendingCreationStarts = 0;
  private onProcessInventoryChanged?: () => void;
  private onSuccessfulProviderSession?: OnSuccessfulProviderSessionCallback;
  private getSessionChildEnv?: SupervisorOptions["getSessionChildEnv"];
  private getAgentApiAccess?: SupervisorOptions["getAgentApiAccess"];
  private onSessionSummary?: OnSessionSummaryCallback;
  private recoverSessionLaunchSettings?: RecoverSessionLaunchSettingsCallback;
  private resolveNativeSessionSource?: SupervisorOptions["resolveNativeSessionSource"];
  private backgroundTasksStopped = false;
  private backgroundStop: Promise<void> | undefined;
  private staleCheckTimer: ReturnType<typeof setInterval>;
  private getPromptCacheKeepaliveSettings?: (
    provider: ProviderName,
  ) => PromptCacheKeepaliveSettings | undefined;
  private sessionInput?: SessionInputPreparation;
  private getClaudeSteerBackgroundBashSettings?: () =>
    | ClaudeSteerBackgroundBashSettings
    | undefined;
  private cacheMissBillingMonitor: CacheMissBillingMonitor;
  private tokenUsageRecorder: SessionTokenUsageRecorder;
  private livenessProbeTimer: ReturnType<typeof setInterval>;
  private agentAuthRouter?: AgentAuthRouter;
  private creationAttachments?: CreationAttachments;
  private sessionMetadataService?: SessionMetadataService;
  private notificationService?: NotificationService;
  private sessionQueuePersistenceService?: SessionQueuePersistenceService;
  private toolResultMediaStore?: ToolResultMediaStore;
  private sandboxStateRoot?: string;
  private getLimitedUserInstructions?: SupervisorOptions["getLimitedUserInstructions"];

  constructor(options: SupervisorOptions) {
    if (options.provider === undefined)
      throw new Error("An explicit provider or null must be provided");
    this.instructionOptions = options;
    this.providerDiscoveryEnabled = options.provider !== null;
    this.provider = options.provider ?? null;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.projectDisplayName = options.projectDisplayName ?? getProjectName;
    this.defaultPermissionMode = options.defaultPermissionMode ?? "default";
    this.eventBus = options.eventBus;
    this.maxWorkers = options.maxWorkers ?? 0; // 0 = unlimited
    this.idlePreemptThresholdMs =
      options.idlePreemptThresholdMs ?? DEFAULT_IDLE_PREEMPT_THRESHOLD_MS;
    this.idleReclaimer = new IdleWorkerReclaimer({
      processes: this.processes,
      minIdleMs: this.idlePreemptThresholdMs,
    });
    this.workerQueue = new WorkerQueue({
      eventBus: options.eventBus,
      maxQueueSize: options.maxQueueSize,
    });
    this.onProcessInventoryChanged = options.onProcessInventoryChanged;
    this.onSuccessfulProviderSession = options.onSuccessfulProviderSession;
    this.getSessionChildEnv = options.getSessionChildEnv;
    this.getAgentApiAccess = options.getAgentApiAccess;
    this.onSessionSummary = options.onSessionSummary;
    this.recoverSessionLaunchSettings = options.recoverSessionLaunchSettings;
    this.resolveNativeSessionSource = options.resolveNativeSessionSource;
    this.getPromptCacheKeepaliveSettings =
      options.getPromptCacheKeepaliveSettings;
    this.sessionInput = options.sessionInput;
    this.getClaudeSteerBackgroundBashSettings =
      options.getClaudeSteerBackgroundBashSettings;
    this.cacheMissBillingMonitor = new CacheMissBillingMonitor({
      eventBus: options.eventBus,
      sessionMetadataService: options.sessionMetadataService,
      getSettings: options.getCacheMissBillingSettings,
    });
    this.tokenUsageRecorder = new SessionTokenUsageRecorder({
      record: options.recordTokenUsage ?? (() => {}),
      resolveUsername: (sessionId) =>
        options.sessionMetadataService?.getMetadata(sessionId)?.createdByUser,
    });
    this.sessionMetadataService = options.sessionMetadataService;
    this.creationAttachments = options.creationAttachments;
    this.agentAuthRouter = options.agentAuthRouter;
    this.notificationService = options.notificationService;
    this.sessionQueuePersistenceService =
      options.sessionQueuePersistenceService;
    this.toolResultMediaStore = options.toolResultMediaStore;
    this.sandboxStateRoot = options.sandboxStateRoot;
    this.getLimitedUserInstructions = options.getLimitedUserInstructions;
    this.activationCoordinator = new SessionActivationCoordinator({
      defaultPermissionMode: this.defaultPermissionMode,
      validateSessionSettings: (sessionId, model, settings) =>
        this.agentAuthRouter?.validateSessionSettings(
          sessionId,
          model,
          settings,
        ) ?? Promise.resolve(),
      sessionMetadataService: this.sessionMetadataService,
      recoverSessionLaunchSettings: this.recoverSessionLaunchSettings,
      readSessionProvider: options.readSessionSummaryForResume,
      getProcess: (processId) => this.getProcess(processId),
      getProcessForSession: (sessionId) => this.getProcessForSession(sessionId),
      unregisterProcess: (process) => this.unregisterProcess(process),
      assertProviderOwnershipSettled: (process, action) =>
        this.assertProviderOwnershipSettled(process, action),
      assertSessionSandboxSettings: (settings) =>
        this.assertSessionSandboxSettings(settings),
      restartProcess: (process, projectPath, mode, settings) =>
        restartConfiguredProcess(
          process,
          settings,
          this.resolveProvider(settings),
          {
            requiresRetainedOwner: () =>
              this.isSavedHostedSession(process.sessionId) ||
              this.requiresRetainedHostedRuntime(process.sessionId, settings),
            hasNativeSource: async (provider) =>
              !!(
                await this.providerResumeAddress(
                  process.sessionId,
                  projectPath,
                  provider,
                )
              )?.source,
            restartRefused: () =>
              new SessionMessageRejectedError(
                "Saved hosted session cannot replace its provider owner for configuration",
              ),
            assertSettings: () => this.assertSessionSandboxSettings(settings),
            start: (provider) => {
              this.unregisterProcess(process);
              return this.createProviderSession(
                projectPath,
                process.projectId,
                mode,
                settings,
                provider,
                process.sessionId,
              );
            },
          },
        ),
      onSuccessfulProviderSession: this.onSuccessfulProviderSession,
    });
    this.hostTransition = new DrainingHostTransition({
      processes: this.processes,
      maxWorkers: this.maxWorkers,
      queue: this.workerQueue,
      activation: this.activationCoordinator,
      metadata: this.sessionMetadataService,
      resolveProvider: (providerName) => this.resolveProvider({ providerName }),
      resolveNativeSessionSource: this.resolveNativeSessionSource,
      router: this.agentAuthRouter,
      unregisterProcess: (process) => this.unregisterProcess(process),
    });

    this.staleCheckTimer = setInterval(
      () => terminateStaleProcesses(this.processes.values()),
      STALE_CHECK_INTERVAL_MS,
    );
    this.staleCheckTimer.unref(); // Don't keep process alive for cleanup
    this.agentAccess = new AgentAccessLeases({
      getAgentApiAccess: options.getAgentApiAccess,
      mintAgentServerAccess: options.mintAgentServerAccess,
    });
    this.events = new SupervisorEventPublisher({
      eventBus: this.eventBus,
      onSessionSummary: this.onSessionSummary,
      processes: this.processes,
      workerQueue: this.workerQueue,
      pendingCreationStarts: () => this.pendingCreationStarts,
      requestMaintenanceSweep: () =>
        this.patientQueues.requestMaintenanceSweep(),
    });
    this.patientQueues = new PatientQueueMaintenance({
      sessionQueuePersistenceService: this.sessionQueuePersistenceService,
      processes: this.processes,
      workerQueue: this.workerQueue,
      isAutomationPausedUntilUserTurn: (sessionId) =>
        this.isAutomationPausedUntilUserTurn(sessionId),
      maybeRunPatientCompactionGate: (process) =>
        this.compaction.maybeRunPatientCompactionGate(process),
      emitWorkerActivity: () => this.events.emitWorkerActivity(),
    });
    this.interrupts = new ProcessInterruptCoordinator({
      interruptTimeoutMs:
        options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS,
      getProcess: (processId) => this.getProcess(processId),
      pauseRecapsUntilUserTurn: (processId) =>
        this.pauseRecapsUntilUserTurn(processId),
      settleStoppingProcessLaunchSettings: (process) =>
        this.activationCoordinator.settleStoppingProcessLaunchSettings(process),
      unregisterProcess: (process) => this.unregisterProcess(process),
      emitSessionStopRequested: (...args) =>
        this.events.emitSessionStopRequested(...args),
      emitSessionAborted: (...args) => this.events.emitSessionAborted(...args),
      reactivateSession: (...args) => this.reactivateSession(...args),
      resumeSession: (...args) => this.resumeSession(...args),
    });
    this.compaction = new SessionCompactionCoordinator({
      sessionMetadataService: this.sessionMetadataService,
      onSessionSummary: this.onSessionSummary,
      postCompactAction: options.postCompactAction,
      isAutomationPausedUntilUserTurn: (sessionId) =>
        this.isAutomationPausedUntilUserTurn(sessionId),
      resolveProvider: (settings) => this.resolveProvider(settings),
      schedulePatientDeferredCheck: (process, delayMs) =>
        this.patientQueues.schedulePatientDeferredCheck(process, delayMs),
    });
    this.copies = new SessionCopyCoordinator({
      sessionMetadataService: this.sessionMetadataService,
      onSessionSummary: this.onSessionSummary,
      resolveNativeSessionSource: this.resolveNativeSessionSource,
      sandboxStateRoot: this.sandboxStateRoot,
      defaultPermissionMode: this.defaultPermissionMode,
      snapshotLaunchSettings: (...args) =>
        this.activationCoordinator.snapshotLaunchSettings(...args),
      resolveProvider: (settings) => this.resolveProvider(settings),
      assertRouterBindingInheritable: (sessionId) =>
        this.assertRouterBindingInheritable(sessionId),
      inheritRouterBinding: (...args) => this.inheritRouterBinding(...args),
      newSessionSandboxOptions: (...args) =>
        this.newSessionSandboxOptions(...args),
      coalesceCreation: (purpose, fence, start) =>
        this.coalesceCreation(purpose, fence, start),
      runCreationAttempt: (fence, execute) =>
        this.runCreationAttempt(fence, execute),
      emitSessionForked: (...args) => this.events.emitSessionForked(...args),
    });
    this.recaps = new SessionRecapCoordinator({
      sessionMetadataService: this.sessionMetadataService,
      eventBus: this.eventBus,
      getProcess: (processId) => this.getProcess(processId),
      isAutomationPausedUntilUserTurn: (sessionId) =>
        this.isAutomationPausedUntilUserTurn(sessionId),
      resolveProvider: (settings) => this.resolveProvider(settings),
      forkSession: (copy) => this.forkSession(copy),
      generateSummary: (providerName, request) =>
        this.generateSummary(providerName, request),
    });
    this.sessionDone = new SessionDoneCoordinator({
      sessionMetadataService: this.sessionMetadataService,
      notificationService: this.notificationService,
      getProcessForSession: (sessionId) => this.getProcessForSession(sessionId),
      cancelInFlightForkedRecap: (process) =>
        this.recaps.cancelInFlightForkedRecap(process),
      requestMaintenanceSweep: () => this.patientQueues.requestFallbackSweep(),
    });
    this.observer = new ProcessEventObserver({
      sessionMetadataService: this.sessionMetadataService,
      eventBus: this.eventBus,
      sessionInput: this.sessionInput,
      toolResultMediaStore: this.toolResultMediaStore,
      dirtyFileEditorService: options.dirtyFileEditorService,
      harnessRelationships: options.harnessRelationships,
      onContextWindowObserved: options.onContextWindowObserved,
      tokenUsageRecorder: this.tokenUsageRecorder,
      cacheMissBillingMonitor: this.cacheMissBillingMonitor,
      activation: this.activationCoordinator,
      compaction: this.compaction,
      recaps: this.recaps,
      events: this.events,
      patientQueues: this.patientQueues,
      terminalStatuses: this.terminalStatuses,
      refreshInstructionRestoration: (process) =>
        this.refreshInstructionRestoration(process),
      resumeAutomationAfterUserTurn: (process) =>
        this.resumeAutomationAfterUserTurn(process),
      finalizePendingDone: (process) =>
        this.sessionDone.finalizePendingDone(process),
      unregisterProcess: (process) => this.unregisterProcess(process),
      launchedProvider: (name) =>
        this.provider?.name === name ? this.provider : getProvider(name),
    });
    this.livenessProbeTimer = setInterval(
      () =>
        probeLongSilentProcesses(
          this.processes.values(),
          () => this.backgroundTasksStopped,
        ),
      LIVENESS_PROBE_CHECK_INTERVAL_MS,
    );
    this.livenessProbeTimer.unref();
  }

  /** Release this supervisor's timers without terminating provider owners. */
  stopBackgroundTasks(): Promise<void> {
    if (this.backgroundStop !== undefined) return this.backgroundStop;
    this.backgroundTasksStopped = true;
    clearInterval(this.staleCheckTimer);
    clearInterval(this.livenessProbeTimer);
    this.backgroundStop = this.patientQueues.stop();
    return this.backgroundStop;
  }

  /** Sandbox request for a new or resumed provider process. */
  private newSessionSandboxOptions(
    provider: ProviderName,
    projectPath: string,
    modelSettings: ModelSettings | undefined,
    resumeSessionId: string | undefined,
  ): PrepareSessionSandboxOptions {
    const username =
      (resumeSessionId
        ? this.sessionMetadataService?.getMetadata(resumeSessionId)
            ?.createdByUser
        : undefined) ?? modelSettings?.instructionUsername;
    return {
      instructions: username
        ? this.getLimitedUserInstructions?.(username)
        : undefined,
      level: modelSettings?.sandboxLevel,
      networkFirewall: modelSettings?.sandboxNetworkFirewall,
      provider,
      projectPath,
      stateKey: modelSettings?.sandboxStateKey,
      resumeSessionId,
      stateRoot: this.sandboxStateRoot,
    };
  }

  /**
   * A persisted project-write sandbox binds every later launch, including
   * wake, deferred messages and restarts that omit sandbox settings.
   * Only a new session may choose a weaker boundary (topics/session-sandboxing.md).
   * The folder is settled here too: a session filed under another project may
   * still have to run where it started.
   */
  private withSettledLaunch(
    sessionId: string,
    requestedProjectPath: string,
    modelSettings: ModelSettings | undefined,
  ): {
    projectPath: string;
    /** The project the session is filed under, wherever it runs. */
    projectId: UrlProjectId;
    modelSettings: ModelSettings | undefined;
  } {
    const settled = this.sessionMetadataService?.getMetadata(sessionId);
    assertProviderSupported(settled?.provider, modelSettings?.providerName);
    if (settled?.executor || modelSettings?.executor) {
      throw new Error(
        "SSH executors have been removed; this session cannot run locally",
      );
    }
    const { folder: projectPath, projectId } = sessionLaunchPlace(
      this.sessionMetadataService,
      sessionId,
      requestedProjectPath,
    );
    if (settled?.sandboxLevel !== "project-write") {
      return { projectPath, projectId, modelSettings };
    }
    const settledFirewall = settled.sandboxNetworkFirewall !== false;
    if (
      modelSettings?.sandboxLevel === "none" ||
      (settledFirewall && modelSettings?.sandboxNetworkFirewall === false)
    ) {
      throw new Error(
        `Session ${sessionId} keeps its settled sandbox; start a new session for a weaker one.`,
      );
    }
    return {
      projectPath,
      projectId,
      modelSettings: {
        ...modelSettings,
        sandboxLevel: "project-write",
        sandboxNetworkFirewall:
          settledFirewall || modelSettings?.sandboxNetworkFirewall === true,
        sandboxStateKey:
          settled.sandboxStateKey ?? modelSettings?.sandboxStateKey,
      },
    };
  }

  private resolveProvider(modelSettings?: ModelSettings): AgentProvider | null {
    if (modelSettings?.executor)
      throw new Error("SSH executors have been removed");
    const providerName = modelSettings?.providerName ?? this.provider?.name;
    if (!providerName) return null;
    if (this.provider?.name === providerName) return this.provider;
    return this.providerDiscoveryEnabled ? getProvider(providerName) : null;
  }

  private resolvePromptSuggestionMode(
    requestedMode: PromptSuggestionMode | undefined,
    provider: Pick<AgentProvider, "supportsNativePromptSuggestions">,
  ): PromptSuggestionMode {
    if (requestedMode === "off") {
      return "off";
    }
    if (provider.supportsNativePromptSuggestions === true) {
      return "native";
    }
    return "off";
  }

  registerPromptCacheKeepaliveViewer(process: Process): () => void {
    if (!process.supportsPromptCacheKeepalive()) {
      return () => {};
    }

    return process.registerPromptCacheKeepaliveLease({
      getInactivityMs: () => {
        const setting = this.getPromptCacheKeepaliveSettings?.(
          process.provider,
        );
        if (!setting?.enabled) {
          return null;
        }
        const inactivityMinutes =
          Number.isFinite(setting.inactivityMinutes) &&
          setting.inactivityMinutes > 0
            ? setting.inactivityMinutes
            : DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES;
        return inactivityMinutes * 60_000;
      },
    });
  }

  // Admission-result coalescing only; entries leave when that invocation settles.
  // Immutable operation intent fixes the result type for any attempt key.
  private readonly savedStarts = new Map<string, Promise<unknown>>();
  private coalesceCreation<T>(
    purpose: "launch" | "copy",
    fence: CreationAttemptFence,
    start: () => Promise<T>,
  ): Promise<T> {
    // beginDispatch advances proof generation inside the same execution.
    const key = `${purpose}:${fence.attemptId}`;
    const previous = this.savedStarts.get(key);
    if (previous !== undefined) return previous as Promise<T>;
    const promise = start().finally(() => this.savedStarts.delete(key));
    this.savedStarts.set(key, promise);
    return promise;
  }

  /** Coalesce concurrent ingress retries while this controller owns preflight. */
  startSavedSession(
    fence: CreationAttemptFence,
    authorize: AuthorizeSessionCreation,
    onStarted?: SessionStartedCallback,
    onFailed?: SessionLaunchOptions["onFailed"],
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    return this.coalesceCreation("launch", fence, () => {
      if (
        this.sessionMetadataService?.creations.assertCurrent(fence).request
          ?.intent === "copy"
      )
        throw new Error(
          "A transcript copy cannot be dispatched as initial native input",
        );
      return this.startSavedSessionOnce(fence, authorize, onStarted, onFailed);
    });
  }

  /** Dispatch already committed intent. The caller must supply current authority. */
  private async startSavedSessionOnce(
    fence: CreationAttemptFence,
    authorize: AuthorizeSessionCreation,
    onStarted?: SessionStartedCallback,
    onFailed?: SessionLaunchOptions["onFailed"],
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    const store = this.sessionMetadataService?.creations;
    if (!store) throw new Error("Durable session storage is unavailable");
    const saved = store.assertCurrent(fence);
    if (!["saved", "queued"].includes(saved.attempt.state)) {
      throw new Error("Creation is not waiting for dispatch");
    }
    const queued = this.workerQueue.findByCreationAttempt(fence.attemptId);
    if (queued) {
      return {
        queued: true,
        queueId: queued.id,
        position: this.workerQueue.getPosition(queued.id)!,
      };
    }
    if (this.isAtCreationCapacity()) {
      if (saved.attempt.state === "saved") store.markQueued(fence);
      const result = this.workerQueue.enqueue({
        type: "new-session",
        projectPath: saved.request!.projectPath,
        projectId: saved.request!.projectId,
        message: { text: "" },
        creationFence: fence,
        authorizeCreation: authorize,
        onStarted,
        onFailed,
      });
      if (isQueueFullError(result)) {
        store.failBeforeEffects(fence, "launch-refused");
        return result;
      }
      return {
        queued: true,
        queueId: result.queueId,
        position: result.position,
      };
    }
    const process = await this.dispatchSavedSession(fence, authorize);
    await this.notifyImmediateStart(
      { onStarted },
      process,
      saved.request!.projectId,
    );
    return process;
  }

  private hostedCreationRuntime(
    saved: SavedSessionCreation,
    fence: CreationAttemptFence,
    namespace: import("../sessions/SessionIdentityStore.js").NativeSessionNamespace,
    authorize: () => Promise<void>,
  ): NonNullable<
    import("../sdk/providers/types.js").StartSessionOptions["creationRuntime"]
  > {
    const store = this.sessionMetadataService!.creations;
    const identity = parseCreationRuntimeIdentity({
      version: 1,
      sessionId: saved.sessionId,
      creationId: fence.creationId,
      attemptId: fence.attemptId,
      generation: fence.generation,
      nativeNamespace: namespace,
      nativeSessionId: this.resolveProvider({
        providerName: saved.request!.provider,
      })?.acceptsChosenSessionId
        ? parseNativeSessionId(saved.sessionId)
        : undefined,
      initialInputId: saved.initialInputId,
    });
    return {
      identity,
      authorize,
      observe(evidence) {
        const current = store.assertCurrent(fence);
        if (!sameCreationRuntimeIdentity(identity, evidence.identity))
          throw new Error("Hosted creation proof does not match saved attempt");
        if (!evidence.nativeSessionId) return;
        const native = nativeSessionRef(
          namespace.family,
          namespace.storageScope,
          evidence.nativeSessionId,
        );
        if (evidence.initialInputConsumed)
          store.confirmOwnedInput(fence, native, identity.initialInputId);
        else if (["dispatching", "bound"].includes(current.attempt.state))
          store.bindNative(fence, native);
      },
    };
  }

  private async reconcileHostedCreation(sessionId: string): Promise<void> {
    if (!isYaSessionId(sessionId) || !isProviderRuntimeHostAvailable()) return;
    const store = this.sessionMetadataService?.creations;
    const saved = store?.getForSession(sessionId);
    if (
      !saved ||
      saved.deleted ||
      saved.request?.launch?.runtimeOwner !== "host" ||
      !this.resolveProvider({ providerName: saved.request.provider })
        ?.getNewSessionNamespace
    )
      return;
    if (
      saved.attempt.state === "bound" &&
      (saved.attempt.delivery === "consumed" || saved.request.intent)
    )
      return;
    const namespace = store!.getDispatchNamespace(saved.attempt);
    if (!namespace) return;
    const runtime = (await listHostedProviderRuntimes(sessionId)).find(
      (value) =>
        value.sessionId === sessionId &&
        value.state !== "closing" &&
        value.creation,
    );
    if (!runtime?.creation) return;
    const contract = this.hostedCreationRuntime(
      saved,
      saved.attempt,
      namespace,
      async () => {
        store!.assertCurrent(saved.attempt);
      },
    );
    contract.observe(runtime.creation);
  }

  private async hostedSavedLaunch(
    sessionId: string,
  ): Promise<ManagedProviderLaunch | undefined> {
    if (!isYaSessionId(sessionId)) return undefined;
    const store = this.sessionMetadataService?.creations;
    const saved = store?.getForSession(sessionId);
    if (saved?.deleted)
      throw new SessionMessageRejectedError("Session creation was deleted");
    if (saved?.request?.launch?.runtimeOwner !== "host") return undefined;
    if (
      !this.resolveProvider({ providerName: saved.request.provider })
        ?.getNewSessionNamespace ||
      !isProviderRuntimeHostAvailable()
    )
      throw new Error("Saved creation host owner is unavailable");
    const namespace = store!.getDispatchNamespace(saved.attempt);
    if (!namespace)
      throw new Error("Saved creation has no dispatched host owner");
    if (
      saved.attempt.state === "bound" &&
      (saved.attempt.delivery === "consumed" || saved.request.intent)
    ) {
      const runtime = (await listHostedProviderRuntimes(sessionId)).find(
        (value) => value.sessionId === sessionId && value.state !== "closing",
      );
      store!.assertCurrent(saved.attempt);
      // A surviving creation worker keeps its original protocol/attempt. After
      // confirmed input and owner loss, continue N; never redispatch saved I.
      if (!runtime || runtime.binding) return undefined;
    }
    const authorize = async () => {
      store!.assertCurrent(saved.attempt);
      if (!isProviderRuntimeHostAvailable())
        throw new Error("Saved creation host owner is unavailable");
    };
    return {
      identity: creationProcessIdentity(store!, saved.attempt, namespace),
      authorize,
      runtime: this.hostedCreationRuntime(
        saved,
        saved.attempt,
        namespace,
        authorize,
      ),
    };
  }

  private isSavedHostedSession(sessionId: string): boolean {
    if (!isYaSessionId(sessionId)) return false;
    const saved =
      this.sessionMetadataService?.creations?.getForSession(sessionId);
    if (saved?.deleted)
      throw new SessionMessageRejectedError("Session creation was deleted");
    return saved?.request?.launch?.runtimeOwner === "host";
  }

  private requiresRetainedHostedRuntime(
    sessionId: string,
    settings?: ModelSettings,
  ): boolean {
    return requiresRetainedScopedRuntime(
      sessionId,
      this.sessionMetadataService,
      () => this.resolveProvider(settings),
    );
  }

  private async dispatchSavedSession(
    fence: CreationAttemptFence,
    authorize: AuthorizeSessionCreation,
  ): Promise<Process> {
    const store = this.sessionMetadataService!.creations;
    return this.runCreationAttempt(fence, async (saved, beginDispatch) => {
      const request = saved.request;
      if (!request?.launch || !saved.initialInputId)
        throw new Error("Saved creation lacks launch/input identity");
      const launch = request.launch;
      assertProviderSupported(request.provider);
      // Runtime and namespace are frozen intent; current authority stays live.
      if (
        !this.resolveProvider({ providerName: request.provider })
          ?.getNewSessionNamespace
      ) {
        throw new Error(
          "This creation requires a dispatcher not yet qualified",
        );
      }
      const hosted = launch.runtimeOwner === "host";
      await authorize(saved);
      store.assertCurrent(fence);
      const modelSettings: ModelSettings = {
        ...launch,
        admissionTier: creationAdmissionTier(saved.context),
        instructionUsername:
          saved.context.owner.kind === "limited"
            ? saved.context.owner.username
            : undefined,
        providerName: request.provider,
        requestedModel: request.settings.requestedModel ?? undefined,
        serviceTier: request.settings.serviceTier ?? undefined,
        thinking: request.settings.thinking ?? undefined,
        effort: request.settings.effort ?? undefined,
      };
      const provider = this.resolveProvider(modelSettings);
      assertSavedProviderLaunch(
        provider,
        hosted,
        Boolean(request.attachments?.files.some((file) => file.inlineImage)),
      );
      if (hosted)
        await assertHostedCreationSupport(request.provider, {
          sandbox: launch.sandboxLevel === "project-write",
        });
      const routed = Boolean(launch.routerAccountId || launch.routerPoolId);
      assertSavedProviderReady(
        store,
        fence,
        provider.name,
        await provider.getAuthStatus(),
        routed,
      );
      const sessionSandbox = await prepareProviderSessionSandbox(
        this.newSessionSandboxOptions(
          provider.name,
          request.projectPath,
          modelSettings,
          undefined,
        ),
      );
      const namespace = await resolveSavedCreationNamespace(
        provider,
        request.projectPath,
        sessionSandbox,
        routed,
      );
      await authorize(store.assertCurrent(fence));
      const attachments = request.attachments
        ? await this.creationAttachments?.materialize(
            request.attachments,
            request.projectPath,
            saved.sessionId,
          )
        : undefined;
      if (request.attachments && !attachments)
        throw new Error("Creation attachment storage is unavailable");
      if (request.attachments) await authorize(store.assertCurrent(fence));
      const currentFence = beginDispatch(namespace);
      const identity = creationProcessIdentity(store, currentFence, namespace);
      const managedIdentity: ManagedProcessIdentity = {
        ...identity,
        bindNative(id) {
          // Claude's first vertical explicitly requests this native spelling.
          if (
            provider.acceptsChosenSessionId &&
            id !== parseNativeSessionId(saved.sessionId)
          )
            throw new Error("Provider did not honor its chosen native id");
          identity.bindNative(id);
        },
      };
      const currentAuthority = async () => {
        await authorize(store.assertCurrent(currentFence));
        if (hosted && !isProviderRuntimeHostAvailable())
          throw new Error("Saved creation runtime owner is unavailable");
      };
      return await this.startProviderSession(
        request.projectPath,
        request.projectId,
        request.intent === "prepare"
          ? undefined
          : {
              text: request.message,
              attachments: attachments?.filter((file) => !file.inlineImage),
              images: attachments
                ? await Promise.all(
                    attachments
                      .filter((file) => file.inlineImage)
                      .map(
                        async (file) =>
                          `data:${file.mimeType};base64,${(await readFile(file.path)).toString("base64")}`,
                      ),
                  )
                : undefined,
              documents: request.input?.documents,
              tempIds: request.input?.tempIds,
              priority: request.input?.priority,
              recapResumeHandled: request.input?.recapResumeHandled,
              uuid: saved.initialInputId,
              automaticSource: request.input?.automaticSource,
              tempId: request.input?.tempId,
              mode: request.input?.mode,
              metadata: {
                ...request.input?.metadata,
                ...(saved.context.owner.kind === "limited"
                  ? { sentByUser: saved.context.owner.username }
                  : {}),
                ...(request.input?.nativeReceiptId
                  ? { apiSubmissionId: request.input.nativeReceiptId }
                  : {}),
              },
            },
        undefined,
        request.settings.permissionMode,
        modelSettings,
        provider,
        false,
        request.intent !== "prepare",
        {
          identity: managedIdentity,
          authorize: currentAuthority,
          sessionSandbox,
          runtime: hosted
            ? this.hostedCreationRuntime(
                saved,
                currentFence,
                namespace,
                currentAuthority,
              )
            : undefined,
        },
      );
    });
  }

  /** The single attempt/effect fence and failure owner for launch and copy. */
  private async runCreationAttempt<T>(
    fence: CreationAttemptFence,
    execute: (
      saved: SavedSessionCreation,
      beginDispatch: (
        namespace: import("../sessions/SessionIdentityStore.js").NativeSessionNamespace,
      ) => CreationAttemptFence,
    ) => Promise<T>,
  ): Promise<T> {
    const store = this.sessionMetadataService!.creations;
    let currentFence = fence;
    this.pendingCreationStarts++;
    try {
      return await execute(store.assertCurrent(fence), (namespace) => {
        currentFence = store.beginDispatch(currentFence, namespace);
        return currentFence;
      });
    } catch (error) {
      try {
        const current = store.assertCurrent(currentFence);
        if (["saved", "queued"].includes(current.attempt.state))
          store.failBeforeEffects(
            currentFence,
            error instanceof ProviderHostOutdated
              ? "provider-host-outdated"
              : "launch-refused",
          );
        else if (
          !recordKnownProviderRefusal(store, currentFence, current, error) &&
          ["dispatching", "bound"].includes(current.attempt.state) &&
          current.attempt.delivery !== "consumed" &&
          !(current.request?.intent && current.attempt.state === "bound")
        )
          store.markUncertain(currentFence);
      } catch (recordError) {
        if (!(recordError instanceof StaleCreationAttempt)) throw recordError;
      }
      throw error;
    } finally {
      this.pendingCreationStarts--;
      this.events.emitWorkerActivity();
      // Reuse the incumbent queue after an admission slot settles. A microtask
      // avoids recursive draining when many saved requests fail preflight.
      queueMicrotask(() => {
        void this.processQueue();
      });
    }
  }

  private readonly creationAdmissions = new Map<
    string,
    { fingerprint: string; promise: Promise<SavedSessionCreation> }
  >();

  private admitPreparedCreation(
    key: string,
    fingerprint: string,
    prepare: () => Promise<SavedSessionCreation>,
  ): Promise<SavedSessionCreation> {
    const previous = this.creationAdmissions.get(key);
    if (previous) {
      if (previous.fingerprint !== fingerprint)
        throw new SessionCreationConflict();
      return previous.promise;
    }
    if (this.creationAdmissions.size >= 16)
      throw new SessionCreationCapacityError();
    const promise = prepare().finally(() =>
      this.creationAdmissions.delete(key),
    );
    this.creationAdmissions.set(key, { fingerprint, promise });
    return promise;
  }

  /** The same eligibility decision is used by ingress adapters and admission. */
  supportsDurableSessionCreation(
    _message: UserMessage,
    modelSettings: ModelSettings | undefined,
    _options: {
      owner?: CreationContext["owner"];
      stagedAttachments?: boolean;
      nativeReceiptId?: string;
      intent?: "prepare";
    } = {},
  ): boolean {
    return Boolean(
      this.resolveProvider(modelSettings)?.getNewSessionNamespace &&
        this.sessionMetadataService?.creations,
    );
  }

  async startSession(
    projectPath: string,
    message: UserMessage,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
    launchOptions?: SessionLaunchOptions,
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    this.assertSessionSandboxSettings(modelSettings);
    const projectId = launchOptions?.projectId ?? encodeProjectId(projectPath);
    const provider = this.resolveProvider(modelSettings);
    assertProviderSupported(modelSettings?.providerName, provider?.name);

    // Every native new-session launch shares admission; capability bits only
    // describe the narrower workflows supported by older clients.
    if (
      launchOptions?.creation &&
      provider &&
      this.sessionMetadataService?.creations &&
      this.supportsDurableSessionCreation(message, modelSettings, {
        owner: launchOptions.creation.context.owner,
        stagedAttachments: Boolean(launchOptions.creation.attachments),
        nativeReceiptId: launchOptions.creation.nativeReceiptId,
        intent: launchOptions.creation.intent,
      })
    ) {
      const store = this.sessionMetadataService.creations;
      const requestId = launchOptions.creation.requestId ?? randomUUID();
      const creation = launchOptions.creation;
      const request = {
        submissionHash: launchOptions.creation.submissionHash,
        lineage: creation.lineage,
        projectId,
        projectPath,
        provider: provider.name,
        message: message.text,
        ...(creation.intent === "prepare"
          ? { intent: "prepare" as const }
          : {}),
        settings: {
          permissionMode: permissionMode ?? this.defaultPermissionMode,
          requestedModel:
            modelSettings?.requestedModel ?? modelSettings?.model ?? null,
          serviceTier: modelSettings?.serviceTier ?? null,
          thinking: modelSettings?.thinking ?? null,
          effort: modelSettings?.effort ?? null,
        },
        launch: snapshotCreationLaunch({
          ...modelSettings,
          promptSuggestionMode: this.resolvePromptSuggestionMode(
            modelSettings?.promptSuggestionMode,
            provider,
          ),
          runtimeOwner: provider.runtimeOwner ?? "local",
        }),
        input: snapshotCreationInput({
          schemaVersion: 1,
          automaticSource:
            message.automaticSource === "project-queue"
              ? "project-queue"
              : undefined,
          tempId: message.tempId,
          documents: message.documents,
          tempIds: message.tempIds,
          priority: message.priority,
          recapResumeHandled: message.recapResumeHandled,
          nativeReceiptId: creation.nativeReceiptId,
          mode: message.mode,
          metadata: message.metadata,
        }),
      };
      const saved = await this.admitPreparedCreation(
        JSON.stringify([creation.context.owner, requestId]),
        creation.submissionHash ??
          JSON.stringify({
            request,
            attachments: creation.attachments,
            legacyFiles: { files: message.attachments, images: message.images },
            context: creation.context,
          }),
        async () => {
          const hasFiles =
            creation.attachments ||
            message.attachments?.length ||
            message.images?.length;
          const attachments = hasFiles
            ? await this.creationAttachments?.seal(
                creation.context.owner,
                requestId,
                creation.attachments,
                { files: message.attachments, images: message.images },
              )
            : undefined;
          if (hasFiles && !attachments)
            throw new Error("Creation attachment storage is unavailable");
          return store.admit({
            requestId,
            context: creation.context,
            request: { ...request, attachments },
          });
        },
      );
      try {
        await launchOptions.creation.onAccepted?.(
          store.assertCurrent(saved.attempt),
        );
        if (this.isAtCreationCapacity() && this.pendingCreationStarts < 16) {
          const preemptable = this.findPreemptableWorker();
          if (preemptable) {
            await launchOptions.creation.authorize(saved);
            store.assertCurrent(saved.attempt);
            await this.preemptWorker(preemptable);
          }
        }
        return await this.startSavedSession(
          saved.attempt,
          launchOptions.creation.authorize,
          launchOptions.onStarted,
          launchOptions.onFailed,
        );
      } catch (error) {
        // Preemption/authority can fail before the dispatcher owns this item.
        try {
          const current = store.assertCurrent(saved.attempt);
          if (["saved", "queued"].includes(current.attempt.state))
            store.failBeforeEffects(saved.attempt, "launch-refused");
        } catch (failure) {
          if (!(failure instanceof StaleCreationAttempt)) throw failure;
        }
        throw error;
      }
    }

    if (provider && this.sessionMetadataService?.creations)
      throw new Error("New native sessions require trusted creation admission");

    if (launchOptions?.creation?.onAccepted)
      throw new Error(
        "This launch shape does not support durable text acceptance",
      );

    // Check if at capacity
    if (this.isAtCapacity()) {
      // Try to preempt an idle worker
      const preemptable = this.findPreemptableWorker();
      if (preemptable) {
        await this.preemptWorker(preemptable);
        // Fall through to start session normally
      } else {
        // A direct Gateway caller cannot observe a deferred validation failure.
        // Fail as busy rather than accept and later discard its prompt. Durable
        // dispatchers provide onFailed and keep their own retryable item.
        if (provider?.name === "claude-gateway" && !launchOptions?.onFailed) {
          return { error: "queue_full", maxQueueSize: this.maxWorkers };
        }
        // Queue the request
        const result = this.workerQueue.enqueue({
          type: "new-session",
          projectPath,
          projectId,
          message,
          permissionMode,
          modelSettings,
          onStarted: launchOptions?.onStarted,
          onFailed: launchOptions?.onFailed,
          onRetryableFailure: launchOptions?.onRetryableFailure,
          retryProviderStartupFailure:
            launchOptions?.retryProviderStartupFailure,
          requireProviderSessionId: launchOptions?.requireProviderSessionId,
        });
        if (isQueueFullError(result)) {
          return result;
        }
        return {
          queued: true,
          queueId: result.queueId,
          position: result.position,
        };
      }
    }

    if (!provider) throw new Error("Requested provider is not available");
    const process = await this.startProviderSession(
      projectPath,
      projectId,
      message,
      undefined,
      permissionMode,
      modelSettings,
      provider,
      launchOptions?.retryProviderStartupFailure,
      launchOptions?.requireProviderSessionId,
      undefined,
    );

    await this.notifyImmediateStart(launchOptions, process, projectId);
    return process;
  }

  /** Run an immediate launch's `onStarted`, as the worker queue does. */
  private async notifyImmediateStart(
    launchOptions: SessionLaunchOptions | undefined,
    process: Process,
    projectId: UrlProjectId,
  ): Promise<void> {
    try {
      await launchOptions?.onStarted?.(process.sessionId, process);
    } catch (error) {
      getLogger().warn(
        {
          event: "session_started_callback_failed",
          sessionId: process.sessionId,
          projectId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Session started but its one-shot association callback failed",
      );
    }
  }

  /**
   * Reactivate an existing session: spawn a live harness process bound to the
   * session id WITHOUT delivering a user turn. The process resumes the session
   * and idles on the queue (the same state it occupies after a completed turn),
   * so the client can read live process state (model options, config) before
   * any message is sent. Idempotent: returns the existing live process if the
   * session is already owned.
   *
   * Provider-agnostic: rides the existing message-less resume path
   * (`createProviderSession` with `resumeSessionId`), so
   * Claude and Codex reactivate with no synthetic turn.
   */
  async reactivateSession(
    requestedProjectPath: string,
    resumeSessionId: string,
    permissionMode?: PermissionMode,
    requestedModelSettings?: ModelSettings,
    options?: SessionReactivationOptions,
  ): Promise<Process> {
    await this.reconcileHostedCreation(resumeSessionId);
    const stored = isYaSessionId(resumeSessionId)
      ? this.sessionMetadataService?.identities?.resolveYa(resumeSessionId)
      : undefined;
    const startup = stored
      ? this.sessionMetadataService?.creations?.getForSession(stored.sessionId)
      : undefined;
    assertProviderSupported(stored?.provider);
    if (
      stored &&
      startup?.request?.launch?.runtimeOwner !== "host" &&
      (!stored.native ||
        (startup &&
          (startup.attempt.state !== "bound" ||
            (startup.attempt.delivery !== "consumed" &&
              !startup.request?.intent))))
    )
      throw new SessionMessageRejectedError(STARTUP_INCOMPLETE);
    const { projectPath, projectId, modelSettings } = this.withSettledLaunch(
      resumeSessionId,
      requestedProjectPath,
      requestedModelSettings,
    );
    this.assertSessionSandboxSettings(modelSettings);
    const overrides = options?.requestedOverrides;
    const overrideSettings = overrides?.modelSettings;
    const requestedOverrides = overrides
      ? {
          ...overrides,
          ...(overrideSettings
            ? {
                modelSettings: this.withSettledLaunch(
                  resumeSessionId,
                  projectPath,
                  overrideSettings,
                ).modelSettings,
              }
            : {}),
        }
      : {
          ...(permissionMode !== undefined ? { permissionMode } : {}),
          ...(modelSettings ? { modelSettings } : {}),
        };

    return this.activationCoordinator.reactivate({
      projectPath,
      projectId,
      sessionId: resumeSessionId,
      permissionMode,
      modelSettings,
      requestedOverrides,
      prepareColdActivation: async () => {
        if (options?.retainedRuntimeOnly || !this.isAtCapacity()) return;
        const preemptable =
          options?.preempt === false ? undefined : this.findPreemptableWorker();
        if (preemptable) {
          await this.preemptWorker(preemptable);
          return;
        }
        // A background away-recap passes preempt:false: it should never evict
        // a live worker just to revive a different session for a recap.
        throw new Error(
          "Cannot reactivate: server is at worker capacity and no idle process can be preempted",
        );
      },
      launchCold: async (resolved) => {
        const provider = this.resolveProvider(resolved.modelSettings);
        if (!provider) throw new Error("Requested provider is not available");
        return this.startProviderSession(
          projectPath,
          projectId,
          undefined,
          resumeSessionId,
          resolved.permissionMode,
          { ...resolved.modelSettings, admissionTier: options?.admissionTier },
          provider,
          false,
          false,
          await this.hostedSavedLaunch(resumeSessionId),
          options?.retainedRuntimeOnly,
        );
      },
    });
  }

  private assertProviderOwnershipSettled(
    process: Process,
    action: string,
  ): void {
    if (!process.hasUnverifiedProviderOwnership) return;
    throw new Error(
      `Cannot ${action} session ${process.sessionId}: prior provider teardown is in progress or unverified`,
    );
  }

  private readRestoredGoal(
    resumeSessionId: string | undefined,
  ): ClaudeGoalSnapshot | null {
    if (!resumeSessionId) return null;
    const goal = readGoalDetails(
      this.sessionMetadataService?.getGoalCommand(resumeSessionId),
    );
    if (goal?.goalStatus !== "paused" || !goal.goalObjective) return null;
    return { objective: goal.goalObjective, status: "paused" };
  }

  private async settleProviderSessionId(
    process: Process,
    expectedPublicSessionId?: string,
  ): Promise<void> {
    try {
      const providerSessionId = await process.waitForProviderSessionId();
      const expectedNativeSessionId =
        expectedPublicSessionId && isYaSessionId(expectedPublicSessionId)
          ? (this.sessionMetadataService?.identities?.resolveYa(
              expectedPublicSessionId,
            )?.native?.id ?? expectedPublicSessionId)
          : expectedPublicSessionId;
      if (
        expectedPublicSessionId !== undefined &&
        (providerSessionId !== expectedNativeSessionId ||
          process.sessionId !== expectedPublicSessionId)
      ) {
        throw new Error(
          `Provider attached session ${providerSessionId} instead of ${expectedNativeSessionId} for ${expectedPublicSessionId}`,
        );
      }
    } catch (error) {
      try {
        await process.abort();
      } catch (abortError) {
        getLogger().warn(
          {
            event: "provider_startup_abort_failed",
            processId: process.id,
            sessionId: process.sessionId,
            projectId: process.projectId,
            error:
              abortError instanceof Error
                ? abortError.message
                : String(abortError),
          },
          "Provider startup failed and its temporary process could not be cleanly aborted",
        );
      }
      throw new RetryableSessionLaunchError(error);
    }
  }

  private async queueInitialProcessMessage(
    process: Process,
    message: UserMessage,
    admittedInitialInput = false,
  ): Promise<void> {
    try {
      // Native command receipts carry exact provider text; YA command
      // emulation belongs to interactive callers, including for the first turn.
      const result =
        admittedInitialInput || message.metadata?.apiSubmissionId
          ? process.queueMessage(message, { allowSteer: false })
          : await queueProcessMessage(
              process,
              message,
              this.sessionMetadataService,
              { allowSteer: false },
            );
      if (!result.success) {
        throw new SessionMessageRejectedError(
          result.error ?? "Failed to queue initial message",
        );
      }
    } catch (error) {
      // This worker is not registered yet; no supervisor cleanup owns it.
      await process.abort();
      throw error;
    }
  }

  private async startCompactFirstProviderResume(
    projectPath: string,
    projectId: UrlProjectId,
    message: UserMessage,
    resumeSessionId: string,
    permissionMode: PermissionMode | undefined,
    modelSettings: ModelSettings | undefined,
    provider: AgentProvider,
  ): Promise<Process> {
    const process = await this.createProviderSession(
      projectPath,
      projectId,
      permissionMode,
      modelSettings,
      provider,
      resumeSessionId,
    );

    try {
      await queueAfterResumeCompaction({
        sessionMetadataService: this.sessionMetadataService,
        process,
        sessionId: resumeSessionId,
        message,
        allowNonIdleStart: true,
      });
      return process;
    } catch (error) {
      await process.abort();
      this.unregisterProcess(process);
      throw error;
    }
  }

  /** Compatibility adapter for message-less activation; one provider start engine. */
  private createProviderSession(
    projectPath: string,
    projectId: UrlProjectId,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
    provider?: AgentProvider,
    resumeSessionId?: string,
    retryProviderStartupFailure = false,
    requireProviderSessionId = false,
  ): Promise<Process> {
    return this.startProviderSession(
      projectPath,
      projectId,
      undefined,
      resumeSessionId,
      permissionMode,
      modelSettings,
      provider,
      retryProviderStartupFailure,
      requireProviderSessionId,
      undefined,
    );
  }

  /** Resolve once at native I/O; application settings and authority keep P. */
  private async providerResumeAddress(
    sessionId: string | undefined,
    projectPath: string,
    provider: AgentProvider,
  ) {
    if (!sessionId || !isYaSessionId(sessionId)) return undefined;
    const identities = this.sessionMetadataService?.identities;
    const stored = identities?.resolveYa(sessionId);
    if (!stored) return undefined;
    assertProviderSupported(stored.provider);
    if (!stored.native) throw new Error("Session has no native continuation");
    const savedCreation =
      this.sessionMetadataService?.creations?.getForSession(sessionId);
    if (
      savedCreation?.request?.launch?.runtimeOwner === "host" &&
      provider.runtimeOwner !== "host"
    )
      throw new Error("Saved creation cannot replace its hosted owner");
    if (!provider.supportsNativeResumeSource) {
      if (stored.native.id !== parseNativeSessionId(sessionId))
        throw new Error("Provider scoped continuation is not qualified");
      return undefined;
    }
    if (provider.runtimeOwner === "host") {
      const runtime = (await listHostedProviderRuntimes(sessionId)).find(
        (value) => value.sessionId === sessionId && value.state !== "closing",
      );
      if (
        runtime &&
        !runtime.binding &&
        !runtime.creation &&
        stored.native.id === parseNativeSessionId(sessionId)
      )
        return { sessionId, retainedRuntimeOnly: true as const };
    }
    const source = await this.resolveNativeSessionSource?.(
      sessionId,
      projectPath,
      provider.name,
    );
    if (
      !source ||
      source.native.id !== stored.native.id ||
      source.native.family !== stored.native.family ||
      source.native.storageScope !== stored.native.storageScope
    )
      throw new Error(
        provider.runtimeOwner === "host"
          ? "Retained provider owner is unavailable without its exact native source"
          : "Stored continuation requires its exact native source",
      );
    const creation =
      this.sessionMetadataService?.creations?.getForSession(sessionId);
    const assertAdmission = () => {
      if (!creation) return;
      const current = this.sessionMetadataService!.creations.assertCurrent(
        creation.attempt,
      );
      if (
        current.attempt.state !== "bound" ||
        (current.attempt.delivery !== "consumed" && !current.request?.intent)
      )
        throw new SessionMessageRejectedError(STARTUP_INCOMPLETE);
    };
    const identity = boundProcessIdentity(
      identities!,
      sessionId,
      stored.native,
      assertAdmission,
    );
    identity.assertInputAdmission();
    return { source, identity, sessionId, retainedRuntimeOnly: false as const };
  }

  private async startProviderSession(
    projectPath: string,
    projectId: UrlProjectId,
    message: UserMessage | undefined,
    resumeSessionId?: string,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
    provider?: AgentProvider,
    retryProviderStartupFailure = false,
    requireProviderSessionId = false,
    managedLaunch?: ManagedProviderLaunch,
    retainedRuntimeOnly = false,
    authorizeResume?: () => void | Promise<void>,
  ): Promise<Process> {
    if (
      !resumeSessionId &&
      this.sessionMetadataService?.creations &&
      !managedLaunch
    )
      throw new Error("New native sessions require an admitted execution");
    const activeProvider = provider ?? this.provider;
    if (!activeProvider) throw new Error("provider is not available");
    if (retainedRuntimeOnly && activeProvider.runtimeOwner !== "host")
      throw new Error(
        "Retained provider owner is unavailable; provider is not hosted",
      );
    if (managedLaunch?.runtime && activeProvider.runtimeOwner !== "host")
      throw new Error(
        "Saved creation cannot replace its hosted owner with a local provider",
      );
    if (
      message?.metadata?.turnEffort &&
      !["codex", "claude", "claude-gateway", "claude-ollama"].includes(
        activeProvider.name,
      )
    ) {
      throw new Error(
        "This provider does not support one-turn effort modifiers",
      );
    }
    const resume = managedLaunch?.runtime
      ? undefined
      : await this.providerResumeAddress(
          resumeSessionId,
          projectPath,
          activeProvider,
        );
    const retainedOnly = retainedRuntimeOnly || !!resume?.retainedRuntimeOnly;
    if (!retainedOnly && !(resumeSessionId && managedLaunch?.runtime))
      modelSettings = await resolveProviderLaunchModel(
        activeProvider,
        modelSettings,
        Boolean(resumeSessionId),
      );
    const managedIdentity = managedLaunch?.identity ?? resume?.identity;

    const processHolder: { process: Process | null } = { process: null };

    const effectiveMode = permissionMode ?? this.defaultPermissionMode;
    const promptSuggestionMode = this.resolvePromptSuggestionMode(
      modelSettings?.promptSuggestionMode,
      activeProvider,
    );
    const compactAtContextTokenLimit = resolveNativeCompactTokenLimit(
      activeProvider,
      modelSettings,
    );
    const launchCompactPercentOverride = resolveLaunchCompactPercentOverride(
      activeProvider,
      modelSettings,
    );
    const tempSessionId =
      managedIdentity?.sessionId ?? resumeSessionId ?? randomUUID();
    const sessionSandboxOptions = this.newSessionSandboxOptions(
      activeProvider.name,
      projectPath,
      modelSettings,
      resumeSessionId,
    );
    const sessionSandbox =
      managedLaunch?.sessionSandbox ??
      (await prepareProviderSessionSandbox(sessionSandboxOptions));

    const agentServerAccess = this.agentAccess.agentServerAccessForLaunch(
      Boolean(sessionSandbox) ||
        modelSettings?.sandboxLevel === "project-write",
    );
    const truncation = resolveLaunchTruncation(
      { sessionMetadataService: this.sessionMetadataService },
      resumeSessionId,
      activeProvider.name,
      modelSettings,
    );
    const routed =
      validateRouterLaunchSelection(modelSettings) ||
      this.sessionMetadataService?.getMetadata(tempSessionId)?.routerBinding;
    if (routed && sessionSandboxOptions?.level === "project-write") {
      throw new Error(
        "Router sessions require a local unsandboxed owner launch",
      );
    }
    if (
      modelSettings?.routerAccountId !== undefined &&
      (typeof modelSettings.routerAccountId !== "string" ||
        !/^[A-Za-z0-9_-]{1,128}$/.test(modelSettings.routerAccountId))
    )
      throw new Error("Invalid router account");
    if (
      modelSettings?.routerPoolId !== undefined &&
      (typeof modelSettings.routerPoolId !== "string" ||
        !/^[a-f0-9-]{36}$/.test(modelSettings.routerPoolId))
    )
      throw new Error("Invalid router pool");
    if (
      modelSettings?.routerPolicy !== undefined &&
      (!modelSettings.routerPoolId ||
        typeof modelSettings.routerPolicy !== "string" ||
        !/^[a-z0-9-]{1,40}$/.test(modelSettings.routerPolicy))
    )
      throw new Error("Invalid router policy");
    if (
      modelSettings?.routerClaudeAiConnectors !== undefined &&
      (typeof modelSettings.routerClaudeAiConnectors !== "boolean" ||
        !(modelSettings.routerAccountId || modelSettings.routerPoolId) ||
        activeProvider.name !== "claude")
    )
      throw new Error("Invalid router connector option");
    if (routed && !this.agentAuthRouter)
      throw new Error("Router integration unavailable");
    const routerLaunch = await this.agentAuthRouter
      ?.launch(
        tempSessionId,
        activeProvider.name,
        modelSettings?.model,
        modelSettings?.routerAccountId,
        modelSettings?.routerPoolId,
        modelSettings?.routerPolicy,
        modelSettings,
      )
      .catch((error: unknown) => {
        throw error instanceof RouterUnavailable
          ? new RouterRefusedBeforeProvider(error)
          : error;
      });
    let startedProviderAbort: (() => void | Promise<void>) | undefined;
    let releaseMemory: ((started?: boolean) => void) | undefined;
    try {
      const admissionTier = launchAdmissionTier(modelSettings, message);
      const authorize = async () => {
        await managedLaunch?.authorize();
        await authorizeResume?.();
      };
      const admit = this.idleReclaimer.admission({
        admissionTier,
        beforeRetry: authorize,
      });
      releaseMemory = await admit(() =>
        reserveLocalMemory(this.processes, activeProvider, admissionTier),
      );
      const agentApiEpoch = this.agentAccess.agentApiEpoch;
      const sandboxed =
        Boolean(sessionSandbox) ||
        modelSettings?.sandboxLevel === "project-write";
      const agentApi = this.agentAccess.agentApiForLaunch(sandboxed);
      const peerApiEpoch = this.agentAccess.peerApiEpoch;
      const instructions = await instructionLaunchOptions(
        this.instructionOptions,
        activeProvider.name,
        resumeSessionId,
        projectId,
        Boolean(sessionSandbox),
        modelSettings,
        managedIdentity?.sessionId,
        retainedOnly,
      );
      await authorize();
      resume?.identity?.assertInputAdmission();
      if (message) managedIdentity?.assertInputAdmission();
      const startOptions: StartSessionOptions = {
        admissionTier,
        creationRuntime: managedLaunch?.runtime,
        onNativeInputConsumed: managedLaunch?.identity
          ? (nativeId, inputId) => {
              managedIdentity!.assertInputAdmission();
              managedIdentity!.bindNative(parseNativeSessionId(nativeId));
              managedIdentity!.observeProviderInput(inputId);
            }
          : undefined,
        publicSessionId: managedIdentity?.sessionId,
        nativeResumeSource: resume?.source,
        assertResumeAdmission: resume?.identity
          ? () => resume.identity!.assertInputAdmission()
          : undefined,
        retainedRuntimeOnly: retainedOnly || undefined,
        routerLaunch,
        machineControl: modelSettings?.machineControl,
        cwd: projectPath,
        resumeSessionId: resume?.source?.native.id ?? resumeSessionId,
        newSessionId:
          resumeSessionId ||
          (managedLaunch && !activeProvider.acceptsChosenSessionId)
            ? undefined
            : tempSessionId,
        ...instructions,
        clientName: modelSettings?.clientName,
        resumeSessionAt: truncation.resumeSessionAt,
        resumeDropsTurn: truncation.resumeDropsTurn,
        permissionMode: effectiveMode,
        model: modelSettings?.model,
        serviceTier: modelSettings?.serviceTier,
        thinking: modelSettings?.thinking,
        effort: modelSettings?.effort,
        ...(compactAtContextTokenLimit === undefined
          ? {}
          : { compactAtContextTokenLimit }),
        ...(launchCompactPercentOverride === undefined
          ? {}
          : { launchCompactPercentOverride }),
        claudeSteerBackgroundBash:
          this.getClaudeSteerBackgroundBashSettings?.(),
        restoredGoal: this.readRestoredGoal(resumeSessionId),
        remoteEnv: modelSettings?.remoteEnv,
        getSessionChildEnv: this.getSessionChildEnv,
        agentServerEnvironment: agentServerEnvironment(agentServerAccess),
        ...agentApi,
        sessionSandbox,
        sessionSandboxOptions,
        shouldEmitLiveDeltas: () =>
          processHolder.process?.hasLiveDeltaSubscribers() ?? false,
        onPermissionModeApplied: (mode) =>
          processHolder.process?.setAppliedPermissionMode(mode),
        onProviderRetentionChange: () =>
          this.observer.handleProviderRetentionChanged(processHolder),
        ...(activeProvider.name === "antigravity" && {
          observeAntigravitySummaries: observeAntigravitySummaries.bind(
            null,
            this.eventBus,
          ),
        }),
        onToolApproval: async (toolName, input, opts) => {
          if (!processHolder.process) {
            return { behavior: "deny", message: "Process not ready" };
          }
          return processHolder.process.handleToolApproval(
            toolName,
            input,
            opts,
          );
        },
      };
      const result = await settleProviderStart(
        admit(() => activeProvider.startSession(startOptions)),
        retryProviderStartupFailure || requireProviderSessionId,
      );
      startedProviderAbort = result.abort;

      const {
        iterator,
        queue,
        abort,
        detachForServerReload,
        activateCallbacks,
        isProcessAlive,
        probeLiveness,
        getProviderActivity,
        getProviderRetention,
        setMaxThinkingTokens,
        setEffort,
        interrupt,
        steer,
        steerUsesMessageQueue,
        supportedModels,
        supportedCommands,
        setModel,
        runProviderCommand,
        publishAgentctlSessionId,
      } = result;

      const options: ProcessConstructorOptions = {
        projectPath,
        projectId,
        sessionId: tempSessionId,
        managedIdentity,
        idleTimeoutMs: this.idleTimeoutMs,
        projectDisplayName: this.projectDisplayName,
        initialState: result.initialTurnState ?? "idle",
        queue,
        sessionQueuePersistenceService: this.sessionQueuePersistenceService,
        toolResultMediaStore: this.toolResultMediaStore,
        abortFn: abort,
        detachForServerReloadFn: detachForServerReload,
        isProcessAlive,
        shouldRetainIdleProcess: (sessionId) =>
          this.shouldRetainIdleProcess(sessionId),
        initialProviderRuntimeStatus: resumeSessionId
          ? this.terminalStatuses.get(resumeSessionId)
          : null,
        probeLivenessFn: probeLiveness,
        getProviderActivityFn: getProviderActivity,
        getProviderRetentionFn: getProviderRetention,
        getRuntimeUnviewedSinceFn: result.getRuntimeUnviewedSince,
        setRuntimeViewerPresenceFn: result.setRuntimeViewerPresence,
        refreshPromptCacheFn: result.refreshPromptCache,
        isAutomationPaused: () =>
          this.isAutomationPausedUntilUserTurn(
            resumeSessionId ?? tempSessionId,
          ),
        pid: () => {
          const p = result.pid;
          return typeof p === "function" ? p() : p;
        },
        setMaxThinkingTokensFn: setMaxThinkingTokens,
        publishAgentSelfSelectionFn: result.publishAgentSelfSelection,
        publishAgentSessionViewsFn: result.publishAgentSessionViews,
        setEffortFn: setEffort,
        effortUpdatesActiveTurn: result.effortUpdatesActiveTurn,
        setServiceTierFn: result.setServiceTier,
        mcpAppRequestFn: result.mcpAppRequest,
        interruptFn: interrupt,
        steerFn: steer,
        steerUsesMessageQueue,
        supportedModelsFn: supportedModels,
        getContextBreakdownFn: result.getContextBreakdown,
        supportedCommandsFn: supportedCommands,
        prepareInputFn: (sessionId, message, commands) =>
          this.sessionInput?.prepareInput(
            sessionId,
            projectId,
            message,
            commands,
            () => {
              const access = this.getAgentApiAccess?.();
              if (sandboxed) return "sandboxed";
              if (!access) return "off";
              if (
                !result.revokeAgentApiAccess ||
                agentApiEpoch !== this.agentAccess.agentApiEpoch
              )
                return activeProvider.name === "codex" &&
                  effectiveMode !== "bypassPermissions"
                  ? "permission-mode"
                  : "launched-before";
              // The launch fixed what this session's credential allows.
              // This server's settings say it only where it launched the
              // session, or an older server's worker does not know.
              return access.management &&
                (result.agentApiManagement ?? agentApi.agentApi?.management)
                ? "commands"
                : "read-only";
            },
          ) ?? message,
        noteSettledFn: (sessionId, note, read) =>
          this.sessionInput?.noteSettled(sessionId, note, read),
        onCommandsObserved: (sessionId, commands) =>
          this.sessionMetadataService?.observeCommandInventory(
            sessionId,
            commands,
          ) ?? Promise.resolve(),
        setModelFn: setModel,
        runProviderCommandFn: runProviderCommand,
        providerInitializesOnFirstMessage:
          activeProvider.initializesOnFirstMessage === true,
        appendConversationContextFn: result.appendConversationContext,
        initializedSessionId: result.initializedSessionId,
        initialSteering: result.initialSteering,
        publishAgentctlSessionIdFn: publishAgentctlSessionId,
        permissionMode: effectiveMode,
        provider: activeProvider.name,
        model: modelSettings?.model,
        requestedModel: modelSettings?.requestedModel,
        gatewayServiceId: result.gatewayServiceId,
        compactAtContextPercent: modelSettings?.compactAtContextPercent,
        compactAtContextWindow: modelSettings?.compactAtContextWindow,
        forceYaOrchestratedCompaction:
          modelSettings?.forceYaOrchestratedCompaction,
        compactAtContextTokenLimit,
        launchCompactPercentOverride,
        serviceTier: modelSettings?.serviceTier,
        thinking: modelSettings?.thinking,
        effort: modelSettings?.effort,
        permissions: modelSettings?.permissions,
        recapMode: modelSettings?.recapMode,
        recapAfterSeconds: modelSettings?.recapAfterSeconds,
        promptSuggestionMode,
        helperSideModel: modelSettings?.helperSideModel,
        sandboxEnforcement: sessionSandbox?.enforcement,
        sandboxStateKey: sessionSandbox?.stateKey,
        sandboxProjectPath: sessionSandbox?.projectPath,
      };
      const process = new Process(iterator, options);
      processHolder.process = process;
      this.agentAccess.holdAgentServerAccess(process, agentServerAccess);
      this.agentAccess.holdAgentApiSession(
        process,
        result,
        agentApiEpoch,
        peerApiEpoch,
      );
      this.instructionSessions.set(process, result);
      this.observer.observeProcessEvents(process);
      activateCallbacks?.();
      await consumePendingRewind(
        { sessionMetadataService: this.sessionMetadataService },
        process,
        resumeSessionId,
        truncation,
      );

      const queueBeforeProviderSettlement =
        !resumeSessionId && requireProviderSessionId;
      if (queueBeforeProviderSettlement && message) {
        await this.queueInitialProcessMessage(
          process,
          message,
          Boolean(managedLaunch),
        );
      }

      // Public identity is final; wait for native identity only when needed
      // (empty preparation exposes its incumbent without a first turn).
      if (queueBeforeProviderSettlement)
        await this.settleProviderSessionId(process);
      if (sessionSandbox)
        await persistProcessSandboxOrAbort(
          this.sessionMetadataService,
          process,
        );

      if (!queueBeforeProviderSettlement && message) {
        await this.queueInitialProcessMessage(
          process,
          message,
          Boolean(managedLaunch),
        );
      }

      await this.activationCoordinator.persistSuccessfulSessionBoundaryOrAbort(
        process,
      );
      // Plan 185: an account switch while this started retired its token.
      const switched = this.agentAuthRouter?.switchedAway(routerLaunch);
      if (switched) {
        await process.terminateAndWait("router account switched");
        throw switched;
      }
      this.registerProcess(process, !resumeSessionId);
      return process;
    } catch (error) {
      if (managedIdentity) {
        if (processHolder.process) {
          const process = processHolder.process;
          const needsOwnership =
            !process.isTerminated || process.hasUnverifiedProviderOwnership;
          const stopped = process.terminateAndWait(
            "managed startup boundary failed",
          );
          if (needsOwnership && !this.processes.has(process.id)) {
            // Failed startup can precede ordinary registration. Keep its real
            // owner visible until teardown verifies; never invent a process.
            this.registerProcess(process, false);
          }
          await stopped;
        } else await startedProviderAbort?.();
      }
      if (routerLaunch && !resumeSessionId) {
        // The connector retains pending cancellation durably if AAR is offline.
        await this.agentAuthRouter?.cancel(tempSessionId).catch(() => {});
      }
      throw error;
    } finally {
      releaseMemory?.(startedProviderAbort !== undefined);
    }
  }

  /** Keep the provider alive unless the interrupt fails or times out. */
  interruptProcess(
    processId: string,
    source = "ya",
  ): Promise<{ success: boolean; supported: boolean; hardAborted?: boolean }> {
    return this.interrupts.interruptProcess(processId, source);
  }

  getMaintenanceScheduleMetrics(): ReturnType<
    PatientQueueMaintenance["getMaintenanceScheduleMetrics"]
  > {
    return this.patientQueues.getMaintenanceScheduleMetrics();
  }

  preserveRestartablePatientQueuesForRestart(): Promise<number> {
    return this.patientQueues.preserveRestartablePatientQueuesForRestart();
  }

  revokeAgentApiAccess(serverId?: string): Promise<void> {
    return this.agentAccess.revokeAgentApiAccess(serverId);
  }

  revokePeerAgentApiAccess(serverId: string, grantId: string): Promise<void> {
    return this.agentAccess.revokePeerAgentApiAccess(serverId, grantId);
  }

  /** Recently stopped processes, one per session that is not live again. */
  getRecentlyTerminatedProcesses(): ProcessInfo[] {
    return this.stoppedProcesses.getRecentlyTerminatedProcesses(
      this.processes.values(),
    );
  }

  /** Whether any worker is processing or waiting for input, for restarts. */
  getWorkerActivity(): ReturnType<
    SupervisorEventPublisher["getWorkerActivity"]
  > {
    return this.events.getWorkerActivity();
  }

  /** A live process is held from idle teardown until this input reaches it. */
  resumeSession(
    ...args: Parameters<Supervisor["resumeOrDeliver"]>
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    return this.hostTransition.afterMigration(args[0], () =>
      whilePreparingInput(this.getProcessForSession(args[0]), () =>
        this.resumeOrDeliver(...args),
      ),
    );
  }

  private async resumeOrDeliver(
    sessionId: string,
    requestedProjectPath: string,
    message: UserMessage,
    permissionMode?: PermissionMode,
    requestedModelSettings?: ModelSettings,
    launchOptions?: SessionLaunchOptions,
    /** This call is the relaunch of a migration that holds the session. */
    migrating = false,
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    if (
      requestedModelSettings?.resumeMode &&
      requestedModelSettings.resumeMode !== "full" &&
      this.isSavedHostedSession(sessionId)
    )
      throw new SessionMessageRejectedError(
        "Saved hosted creation requires retained-owner resume",
      );
    await this.reconcileHostedCreation(sessionId);
    const identity = isYaSessionId(sessionId)
      ? this.sessionMetadataService?.identities?.resolveYa(sessionId)
      : undefined;
    const startup = identity
      ? this.sessionMetadataService?.creations?.statusForSession(
          identity.sessionId,
        )
      : undefined;
    assertProviderSupported(identity?.provider);
    const preparedIncumbent =
      startup?.initialInputExpected === false &&
      ["dispatching", "bound"].includes(startup.state) &&
      !this.getProcessForSession(sessionId)?.isTerminated &&
      Boolean(this.getProcessForSession(sessionId));
    if (
      identity &&
      !preparedIncumbent &&
      (!identity.native ||
        (startup &&
          (startup.state !== "bound" ||
            (startup.delivery !== "consumed" &&
              startup.initialInputExpected !== false))))
    ) {
      throw new SessionMessageRejectedError(STARTUP_INCOMPLETE);
    }
    const { projectPath, projectId, modelSettings } = this.withSettledLaunch(
      sessionId,
      requestedProjectPath,
      requestedModelSettings,
    );
    this.assertSessionSandboxSettings(modelSettings);
    const relaunch = (
      mode: PermissionMode | undefined,
      settings: ModelSettings | undefined,
    ) =>
      this.resumeOrDeliver(
        sessionId,
        projectPath,
        message,
        mode,
        settings,
        launchOptions,
        true,
      );
    await this.activationCoordinator.waitForActivation(sessionId);

    if (launchOptions?.authorizeResume)
      assertStoppedResume(this.getProcessForSession(sessionId));

    const existingProcessId = this.sessionToProcess.get(sessionId);
    if (existingProcessId) {
      const existingProcess = this.processes.get(existingProcessId);
      if (existingProcess) {
        this.assertProviderOwnershipSettled(existingProcess, "resume");
        // Check if process is terminated - if so, start a fresh one
        if (existingProcess.isTerminated) {
          this.unregisterProcess(existingProcess);
        } else {
          this.assertProcessSandboxMatches(existingProcess, modelSettings);
          let restartExistingProcess = false;
          // Check if thinking/effort settings changed
          const thinkingWasRequested = modelSettings?.thinking !== undefined;
          const effortWasRequested =
            thinkingWasRequested || modelSettings?.effort !== undefined;
          const thinkingChanged =
            thinkingWasRequested &&
            !thinkingConfigsEqual(
              existingProcess.thinking,
              modelSettings?.thinking,
            );
          const effortChanged =
            effortWasRequested &&
            existingProcess.effort !== modelSettings?.effort;

          if (
            thinkingChanged ||
            effortChanged ||
            (modelSettings?.model &&
              modelSettings.model !== existingProcess.model)
          ) {
            await this.agentAuthRouter?.validateSessionSettings(
              sessionId,
              modelSettings?.model ?? existingProcess.model,
              {
                thinking: modelSettings?.thinking ?? existingProcess.thinking,
                effort: effortWasRequested
                  ? modelSettings?.effort
                  : existingProcess.effort,
                serviceTier:
                  modelSettings?.serviceTier ?? existingProcess.serviceTier,
              },
            );
          }
          if (thinkingChanged || effortChanged) {
            if (
              thinkingChanged &&
              !effortChanged &&
              canApplyThinkingConfigDynamically(
                existingProcess.thinking,
                modelSettings?.thinking,
              ) &&
              existingProcess.supportsThinkingModeChange
            ) {
              // Toggle adaptive/disabled dynamically via deprecated API
              const tokens =
                modelSettings?.thinking?.type === "disabled" ? 0 : 1;
              const changed = await existingProcess.setMaxThinkingTokens(
                tokens === 0 ? undefined : tokens,
              );
              if (changed) {
                existingProcess.updateThinkingConfig(
                  modelSettings?.thinking,
                  modelSettings?.effort,
                );
              } else {
                const log = getLogger();
                log.warn(
                  {
                    event: "thinking_mode_change_failed",
                    sessionId,
                    processId: existingProcess.id,
                  },
                  "Failed to change thinking mode dynamically",
                );
              }
            } else {
              if (
                this.isSavedHostedSession(sessionId) ||
                this.requiresRetainedHostedRuntime(sessionId, modelSettings)
              )
                throw new SessionMessageRejectedError(
                  "Saved hosted session cannot replace its provider owner for configuration",
                );
              // Effort changed or no dynamic support: restart process
              const log = getLogger();
              log.info(
                {
                  event: "thinking_mode_changed_restart",
                  sessionId,
                  processId: existingProcess.id,
                  oldThinking: existingProcess.thinking?.type,
                  oldThinkingDisplay:
                    existingProcess.thinking?.type === "adaptive" ||
                    existingProcess.thinking?.type === "enabled"
                      ? existingProcess.thinking.display
                      : undefined,
                  oldEffort: existingProcess.effort,
                  newThinking: modelSettings?.thinking?.type,
                  newThinkingDisplay:
                    modelSettings?.thinking?.type === "adaptive" ||
                    modelSettings?.thinking?.type === "enabled"
                      ? modelSettings.thinking.display
                      : undefined,
                  newEffort: modelSettings?.effort,
                },
                "Thinking/effort changed, restarting process",
              );
              await existingProcess.abort();
              this.unregisterProcess(existingProcess);
              restartExistingProcess = true;
              // Fall through to start a new session with the updated settings
            }
          }
          // Update permission mode if specified
          if (!restartExistingProcess && permissionMode) {
            existingProcess.setPermissionMode(permissionMode);
          }
          // Queue message to existing process (if we didn't fall through to restart)
          if (!restartExistingProcess && !existingProcess.isTerminated) {
            const moved =
              !migrating &&
              (await this.hostTransition.migrate(
                {
                  process: existingProcess,
                  projectPath,
                  message,
                  requested: requestedModelSettings,
                },
                relaunch,
              ));
            if (moved) return moved.result;
            if (modelSettings?.resumeMode === "compact-first") {
              await queueAfterResumeCompaction({
                sessionMetadataService: this.sessionMetadataService,
                process: existingProcess,
                sessionId,
                message,
              });
              if (launchOptions?.requireProviderSessionId) {
                await this.settleProviderSessionId(existingProcess);
              }
              return existingProcess;
            }

            const result = await queueProcessMessage(
              existingProcess,
              message,
              this.sessionMetadataService,
            );
            if (result.success) {
              if (launchOptions?.requireProviderSessionId) {
                await this.settleProviderSessionId(existingProcess);
              }
              return existingProcess;
            }
            // A rejected command is not evidence that the worker died.
            if (!existingProcess.isTerminated) {
              throw new SessionMessageRejectedError(
                result.error ?? "Failed to queue message",
              );
            }
            // Failed to queue to a terminated process; clean up and start fresh.
            // Idle teardown may have started during an awaited configuration step.
            this.assertProviderOwnershipSettled(existingProcess, "resume");
            this.unregisterProcess(existingProcess);
          }
        }
      }
    }

    return resumeColdWorker(
      sessionId,
      projectPath,
      message,
      permissionMode,
      modelSettings,
      { ...launchOptions, projectId: launchOptions?.projectId ?? projectId },
      {
        queue: this.workerQueue,
        activation: this.activationCoordinator,
        getProcessForSession: (id) => this.getProcessForSession(id),
        isAtCapacity: () => this.isAtCapacity(),
        findPreemptableWorker: () => this.findPreemptableWorker(),
        preemptWorker: (process) => this.preemptWorker(process),
        startSession: (...args) => this.startSessionInternal(...args),
        settleProviderSessionId: (process, id) =>
          this.settleProviderSessionId(process, id),
        // A migration's own retry must not wait for that migration.
        retry: () =>
          migrating
            ? relaunch(permissionMode, modelSettings)
            : this.resumeSession(
                sessionId,
                projectPath,
                message,
                permissionMode,
                modelSettings,
                launchOptions,
              ),
      },
    );
  }

  /** Whether the resolved provider has a real transcript-fork primitive. */
  supportsForkSession(providerName?: ProviderName): boolean {
    const provider = this.resolveProvider(
      providerName ? { providerName } : undefined,
    );
    return typeof provider?.forkSession === "function";
  }

  /**
   * Fork a session's transcript into a new resumable session, optionally
   * sliced at a message UUID. Throws when the provider has no fork
   * primitive — fork must not be emulated (see
   * topics/session-context-actions.md).
   */
  forkSession(options: SessionCopyOptions): Promise<SessionCopyResult> {
    return this.copies.copySession(options, "fork");
  }

  cloneSession(options: SessionCopyOptions): Promise<SessionCopyResult> {
    return this.copies.copySession(options, "clone");
  }

  /**
   * Refuse a copy of a router-pinned session whose pin a child could not
   * inherit, before any transcript is written.
   */
  assertRouterBindingInheritable(sourceSessionId: string): void {
    assertRouterBindingInheritable(
      {
        agentAuthRouter: this.agentAuthRouter,
        sessionMetadataService: this.sessionMetadataService,
      },
      sourceSessionId,
    );
  }

  /** Pin a new copy to its source's router account, or discard the copy. */
  inheritRouterBinding(
    sourceSessionId: string,
    childSessionId: string,
    discard: () => Promise<void>,
  ): Promise<void> {
    return inheritRouterBinding(
      {
        agentAuthRouter: this.agentAuthRouter,
        sessionMetadataService: this.sessionMetadataService,
      },
      sourceSessionId,
      childSessionId,
      discard,
    );
  }

  resolveForkLaunchSettings(
    sessionId: string,
    projectPath: string,
    providerName: ProviderName,
    overrides: SuccessorLaunchOverrides = {},
  ): Promise<EffectiveSessionLaunchSettingsValue> {
    return this.copies.resolveForkLaunchSettings(
      sessionId,
      projectPath,
      providerName,
      overrides,
    );
  }

  recordForkLaunchSettings(
    sessionId: string,
    settings: EffectiveSessionLaunchSettingsValue,
  ): Promise<void> {
    return this.copies.recordForkLaunchSettings(sessionId, settings);
  }

  generateSummary(
    providerName: ProviderName | undefined,
    request: SummaryGenerationRequest<string>,
  ): Promise<SummaryGenerationResult> {
    return this.copies.generateSummary(providerName, request);
  }

  /**
   * Open the private Claude transcript directory a sandboxed session with
   * this state key and project uses, for a host-side transcript copy.
   */
  openClaudeSandboxTranscriptDirectory(options: {
    stateKey: string;
    projectPath: string;
  }): ReturnType<typeof openClaudeSandboxTranscriptDirectory> {
    return openClaudeSandboxTranscriptDirectory({
      ...options,
      stateRoot: this.sandboxStateRoot,
    });
  }

  isAutomationPausedUntilUserTurn(sessionId: string): boolean {
    return this.sessionDone.isAutomationPausedUntilUserTurn(sessionId);
  }

  /** Pause recaps and abort a running one until the next user turn. */
  pauseRecapsUntilUserTurn(processId: string): Promise<boolean> {
    return this.recaps.pauseRecapsUntilUserTurn(processId);
  }

  isRecapPausedUntilUserTurn(sessionId: string): boolean {
    return this.recaps.isRecapPausedUntilUserTurn(sessionId);
  }

  requestRecap(
    processId: string,
    options?: { sinceMs?: number | null; revived?: boolean },
  ): Promise<RecapOutcome> {
    return this.recaps.requestRecap(processId, options);
  }

  /**
   * The user's explicit choice for an item whose compact-first attempt
   * failed: deliver it at its ordinary boundary without compacting.
   */
  deliverPatientWithoutCompaction(process: Process, tempId: string): boolean {
    return this.compaction.deliverPatientWithoutCompaction(process, tempId);
  }

  requestSessionBoundaryAndAbort(
    sessionId: string,
    command: SyntheticSessionBoundaryCommand = "/done",
  ): Promise<SessionBoundaryStopResult> {
    return requestSessionBoundaryAndAbort(
      {
        sessionMetadataService: this.sessionMetadataService,
        sessionDone: this.sessionDone,
        disableSessionAutoResume: (id) => this.disableSessionAutoResume(id),
        abortSessionWithVerification: (id) =>
          this.abortSessionWithVerification(id),
      },
      sessionId,
      command,
    );
  }

  disableSessionAutoResume(sessionId: string): Promise<ResumeExemptionResult> {
    return disableSessionAutoResume(
      { sessionMetadataService: this.sessionMetadataService },
      sessionId,
    );
  }

  async requestSessionDone(
    sessionId: string,
    command: SyntheticSessionBoundaryCommand = "/done",
  ): Promise<SessionDoneResult> {
    return this.sessionDone.requestSessionDone(sessionId, command);
  }

  async pauseSessionAutomation(sessionId: string): Promise<void> {
    await this.sessionDone.pauseSessionAutomation(sessionId);
    await this.refreshInstructionRestoration(
      this.getProcessForSession(sessionId),
    );
  }

  private resumeAutomationAfterUserTurn(process: Process): void {
    this.sessionDone.resumeAfterUserTurn(process);
    void this.refreshInstructionRestoration(process);
  }

  getProcess(processId: string): Process | undefined {
    return this.processes.get(processId);
  }

  reconfigureProcess(
    processId: string,
    updates: ModelSettings,
  ): Promise<Process | null> {
    return this.activationCoordinator.reconfigureProcess(processId, updates);
  }

  configureProcessRecaps(
    processId: string,
    config: {
      recapMode?: RecapMode;
      recapAfterSeconds?: number;
      helperSideModel?: string;
    },
  ): Process | null {
    const process = this.getProcess(processId);
    if (
      !process ||
      process.isTerminated ||
      process.hasUnverifiedProviderOwnership
    ) {
      return null;
    }
    const sandboxError = getSessionSandboxSettingsError(
      process.sandboxEnforcement?.effective,
      config.recapMode,
    );
    if (sandboxError) {
      throw new Error(sandboxError);
    }
    process.setRecapConfig(config);
    this.events.emitOwnershipChange(
      process.sessionId,
      process.projectId,
      sessionOwnershipFromProcess(process),
    );
    return process;
  }

  getProcessForSession(sessionId: string): Process | undefined {
    const processId = this.sessionToProcess.get(sessionId);
    if (!processId) return undefined;
    return this.processes.get(processId);
  }

  /**
   * Durable session state for projections a live subscription must build from
   * the same sources the request routes use — a queued boundary outlives the
   * Process that requested it.
   */
  getSessionMetadataService(): SessionMetadataService | undefined {
    return this.sessionMetadataService;
  }

  getProviderRuntimeStatusForSession(sessionId: string): ProviderRuntimeStatus {
    return (
      this.getProcessForSession(sessionId)?.getProviderRuntimeStatus() ??
      this.terminalStatuses.get(sessionId) ??
      null
    );
  }

  /**
   * Queue a message to an existing session, applying live configuration when
   * the provider supports it and otherwise restarting with the new settings.
   *
   * @returns The process (possibly new), none when its relaunch waits in the
   * worker queue with the message, or an error object
   */
  queueMessageToSession(
    ...args: Parameters<Supervisor["configureAndQueue"]>
  ): ReturnType<Supervisor["configureAndQueue"]> {
    return this.hostTransition.afterMigration(args[0], () =>
      whilePreparingInput(this.getProcessForSession(args[0]), () =>
        this.configureAndQueue(...args),
      ),
    );
  }

  private async configureAndQueue(
    sessionId: string,
    projectPath: string,
    message: UserMessage,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
  ): Promise<
    | { success: true; process: Process; restarted: boolean }
    | { success: true; process?: undefined; restarted: true }
    | { success: false; error: string }
  > {
    const process = this.getProcessForSession(sessionId);
    if (!process) {
      return { success: false, error: "No active process for session" };
    }

    if (process.isTerminated) {
      return { success: false, error: "Process terminated" };
    }

    // Record delivery intent at the ingress boundary, before the dynamic
    // thinking/effort/service-tier updates below can await. An idle-threshold
    // compaction check that is mid-flight must observe that a turn has arrived
    // and yield, even while the process still reports `idle` during those
    // awaits.
    process.noteInputIntent();

    const isActiveSteeringMessage =
      message.metadata?.deliveryIntent === "steer" &&
      process.state.type === "in-turn";
    const hasExplicitThinkingSettings =
      modelSettings?.thinking !== undefined ||
      modelSettings?.effort !== undefined;
    const requestedThinking = isActiveSteeringMessage
      ? process.thinking
      : hasExplicitThinkingSettings
        ? modelSettings?.thinking
        : process.thinking;
    const requestedEffort = isActiveSteeringMessage
      ? process.effort
      : hasExplicitThinkingSettings
        ? modelSettings?.effort
        : process.effort;
    const requestedServiceTier = isActiveSteeringMessage
      ? process.serviceTier
      : (modelSettings?.serviceTier ?? process.serviceTier);
    const hasExplicitCompactSettings =
      modelSettings !== undefined &&
      (Object.hasOwn(modelSettings, "compactAtContextPercent") ||
        Object.hasOwn(modelSettings, "compactAtContextWindow") ||
        Object.hasOwn(modelSettings, "forceYaOrchestratedCompaction"));
    const requestedCompactSettings = isActiveSteeringMessage
      ? {
          compactAtContextPercent: process.compactAtContextPercent,
          compactAtContextWindow: process.compactAtContextWindow,
          forceYaOrchestratedCompaction: process.forceYaOrchestratedCompaction,
        }
      : hasExplicitCompactSettings
        ? {
            compactAtContextPercent: modelSettings?.compactAtContextPercent,
            compactAtContextWindow: modelSettings?.compactAtContextWindow,
            forceYaOrchestratedCompaction:
              modelSettings?.forceYaOrchestratedCompaction,
          }
        : {
            compactAtContextPercent: process.compactAtContextPercent,
            compactAtContextWindow: process.compactAtContextWindow,
            forceYaOrchestratedCompaction:
              process.forceYaOrchestratedCompaction,
          };
    const effectiveProvider = this.resolveProvider({
      providerName: process.provider,
    });
    const requestedCompactTokenLimit = isActiveSteeringMessage
      ? process.compactAtContextTokenLimit
      : resolveNativeCompactTokenLimit(
          effectiveProvider,
          requestedCompactSettings,
        );
    const compactThresholdChanged =
      hasExplicitCompactSettings &&
      !isActiveSteeringMessage &&
      process.compactAtContextTokenLimit !== requestedCompactTokenLimit;
    const hasExplicitLaunchCompactPercentOverride =
      modelSettings !== undefined &&
      Object.hasOwn(modelSettings, "claudeAutoCompactPercentOverride");
    const requestedLaunchCompactPercentOverride = isActiveSteeringMessage
      ? process.launchCompactPercentOverride
      : hasExplicitLaunchCompactPercentOverride
        ? resolveLaunchCompactPercentOverride(effectiveProvider, modelSettings)
        : process.launchCompactPercentOverride;
    const launchCompactPercentOverrideChanged =
      hasExplicitLaunchCompactPercentOverride &&
      !isActiveSteeringMessage &&
      process.launchCompactPercentOverride !==
        requestedLaunchCompactPercentOverride;

    // Check if service tier/thinking/effort/launch compaction settings changed.
    // Service tier is cost-affecting, so changes require an explicit restart
    // rather than being inferred from a normal prompt.
    const serviceTierChanged = process.serviceTier !== requestedServiceTier;
    const thinkingChanged = !thinkingConfigsEqual(
      process.thinking,
      requestedThinking,
    );
    const effortChanged = process.effort !== requestedEffort;

    if (
      serviceTierChanged ||
      thinkingChanged ||
      effortChanged ||
      compactThresholdChanged ||
      launchCompactPercentOverrideChanged
    ) {
      await this.agentAuthRouter?.validateSessionSettings(
        sessionId,
        process.model,
        {
          thinking: requestedThinking,
          effort: requestedEffort,
          serviceTier: requestedServiceTier,
        },
      );
      if (
        !serviceTierChanged &&
        !compactThresholdChanged &&
        !launchCompactPercentOverrideChanged &&
        thinkingChanged &&
        !effortChanged &&
        canApplyThinkingConfigDynamically(
          process.thinking,
          requestedThinking,
        ) &&
        process.supportsThinkingModeChange
      ) {
        // Toggle thinking dynamically via deprecated API (works for auto↔off)
        const tokens = requestedThinking?.type === "disabled" ? 0 : 1;
        const changed = await process.setMaxThinkingTokens(
          tokens === 0 ? undefined : tokens,
        );
        if (changed) {
          process.updateThinkingConfig(requestedThinking, requestedEffort);
        } else {
          const log = getLogger();
          log.warn(
            {
              event: "thinking_mode_change_failed_queue",
              sessionId,
              processId: process.id,
            },
            "Failed to change thinking mode dynamically on queue",
          );
        }
      } else if (
        !serviceTierChanged &&
        !compactThresholdChanged &&
        !launchCompactPercentOverrideChanged &&
        !thinkingChanged &&
        effortChanged &&
        process.supportsEffortChange
      ) {
        const changed = await process.setEffort(requestedEffort);
        if (!changed) {
          throw new Error("Provider did not apply the effort change");
        }
      } else {
        // Launch-scoped configuration changed or no dynamic support: restart.
        const log = getLogger();
        log.info(
          {
            event: "launch_scoped_settings_changed_queue_restart",
            sessionId,
            processId: process.id,
            oldThinking: process.thinking?.type,
            oldEffort: process.effort,
            oldServiceTier: process.serviceTier,
            newThinking: requestedThinking?.type,
            newEffort: requestedEffort,
            newServiceTier: requestedServiceTier,
            oldCompactAtContextTokenLimit: process.compactAtContextTokenLimit,
            newCompactAtContextTokenLimit: requestedCompactTokenLimit,
            oldLaunchCompactPercentOverride:
              process.launchCompactPercentOverride,
            newLaunchCompactPercentOverride:
              requestedLaunchCompactPercentOverride,
          },
          "Launch-scoped session settings changed on queue, restarting process",
        );

        await process.abort();
        this.unregisterProcess(process);

        const restartModelSettings: ModelSettings = {
          ...modelSettings,
          ...requestedCompactSettings,
          claudeAutoCompactPercentOverride:
            requestedLaunchCompactPercentOverride,
          serviceTier: requestedServiceTier,
          recapMode: modelSettings?.recapMode ?? process.recapMode,
          recapAfterSeconds:
            modelSettings?.recapAfterSeconds ?? process.recapAfterSeconds,
          promptSuggestionMode:
            modelSettings?.promptSuggestionMode ?? process.promptSuggestionMode,
          helperSideModel:
            modelSettings?.helperSideModel ?? process.helperSideModel,
        };

        const result = await this.resumeSession(
          sessionId,
          projectPath,
          message,
          permissionMode,
          restartModelSettings,
        );

        if ("id" in result) {
          return { success: true, process: result, restarted: true };
        }
        return { success: false, error: "Request was queued or failed" };
      }
    }

    // Queue to existing process (dynamic thinking change already applied if needed)
    if (permissionMode) {
      process.setPermissionMode(permissionMode);
    }
    process.updateCompactThresholdSettings({
      percent: requestedCompactSettings.compactAtContextPercent,
      contextWindow: requestedCompactSettings.compactAtContextWindow,
      forceYaOrchestratedCompaction:
        requestedCompactSettings.forceYaOrchestratedCompaction,
    });

    const moved = await this.hostTransition.migrate(
      { process, projectPath, message, requested: modelSettings },
      (mode, settings) =>
        this.resumeOrDeliver(
          sessionId,
          projectPath,
          message,
          mode,
          settings,
          undefined,
          true,
        ),
    );
    if (moved) {
      if ("error" in moved.result)
        return { success: false, error: "Worker queue is full" };
      // A queued launch owns the message; a failure here would invite a resend.
      return "id" in moved.result
        ? { success: true, process: moved.result, restarted: true }
        : { success: true, restarted: true };
    }

    const result = await queueProcessMessage(
      process,
      message,
      this.sessionMetadataService,
    );
    if (result.success) {
      return { success: true, process, restarted: false };
    }

    return { success: false, error: result.error ?? "Failed to queue message" };
  }

  async prepareForServerReload(process: Process): Promise<void> {
    await this.activationCoordinator.prepareForServerReload(process);
  }

  hasMatchingPersistedLaunchSettings(process: Process): boolean {
    return this.activationCoordinator.hasMatchingPersistedLaunchSettings(
      process,
    );
  }

  getAllProcesses(): Process[] {
    return Array.from(this.processes.values());
  }

  getIdleTimeoutMs(): number {
    return this.idleTimeoutMs;
  }

  updateIdleTimeoutMs(idleTimeoutMs: number): void {
    if (!Number.isFinite(idleTimeoutMs)) {
      throw new Error("Idle reap timeout must be finite");
    }
    this.idleTimeoutMs = idleTimeoutMs;
    for (const process of this.processes.values()) {
      process.updateIdleTimeoutMs(idleTimeoutMs);
    }
  }

  private shouldRetainIdleProcess(sessionId: string): boolean {
    if (this.isAutomationPausedUntilUserTurn(sessionId)) {
      return false;
    }
    const process = this.getProcessForSession(sessionId);
    return process?.hasPatientDeferredMessages() === true;
  }

  getProcessInfoList(): ProcessInfo[] {
    return this.getAllProcesses().map((p) => p.getInfo());
  }

  /**
   * Check if a session was ever owned by this server instance.
   * Used to determine if orphaned tool detection should be trusted.
   * For sessions we never owned (external), we can't know if tools were interrupted.
   */
  wasEverOwned(sessionId: string): boolean {
    return this.everOwnedSessions.has(sessionId);
  }

  async abortProcess(processId: string): Promise<boolean> {
    return (await this.abortProcessWithVerification(processId)) !== null;
  }

  async abortProcessWithVerification(
    processId: string,
  ): Promise<ProcessAbortResult | null> {
    const process = this.processes.get(processId);
    if (!process) return null;

    const log = getLogger();
    log.info(
      {
        event: "session_abort_requested",
        sessionId: process.sessionId,
        processId: process.id,
        projectId: process.projectId,
        currentState: process.state.type,
      },
      `Session abort requested: ${process.sessionId}`,
    );

    // Emit session-aborted event BEFORE aborting, so ExternalSessionTracker
    // can set up the grace period before any file changes arrive
    this.events.emitSessionAborted(process.sessionId, process.projectId);

    const result = await process.abort();
    await this.activationCoordinator.settleStoppingProcessLaunchSettings(
      process,
    );
    this.unregisterProcess(process);
    log.info(
      {
        event: "session_abort_verified",
        sessionId: result.sessionId,
        processId: result.processId,
        pid: result.pid,
        verification: result.verification,
      },
      result.pid === undefined
        ? `Session abort verified: ${result.sessionId}`
        : `Session abort verified: ${result.sessionId} (PID ${result.pid})`,
    );
    return result;
  }

  async abortSessionWithVerification(
    sessionId: string,
  ): Promise<ProcessAbortResult | null> {
    const process = this.getProcessForSession(sessionId);
    return process ? this.abortProcessWithVerification(process.id) : null;
  }

  async refreshInstructionRestoration(only?: Process): Promise<void> {
    const settings =
      this.instructionOptions.getInstructionRestorationSettings?.();
    for (const [process, session] of this.instructionSessions) {
      if (only && only !== process) continue;
      const enabled =
        settings?.providers[process.provider] && !process.sandboxEnforcement;
      try {
        await session.configureInstructionRestoration?.({
          settings: enabled ? settings : null,
          paused:
            process.state.type === "waiting-input" ||
            this.isAutomationPausedUntilUserTurn(process.sessionId) ||
            this.isRecapPausedUntilUserTurn(process.sessionId),
        });
      } catch (error) {
        getLogger().warn(
          { err: error, sessionId: process.sessionId },
          "Instruction restoration configuration failed",
        );
      }
    }
  }

  private registerProcess(process: Process, isNewSession: boolean): void {
    this.observer.observeProcessEvents(process);

    const log = getLogger();
    log.info(
      {
        event: "session_registered",
        sessionId: process.sessionId,
        processId: process.id,
        projectId: process.projectId,
        projectPath: process.projectPath,
        isNewSession,
        permissionMode: process.permissionMode,
      },
      `Session registered: ${process.sessionId} (process: ${process.id})`,
    );

    this.processes.set(process.id, process);
    this.sessionToProcess.set(process.sessionId, process.id);
    this.everOwnedSessions.add(process.sessionId);
    process.publishAgentSessionViews(
      this.sessionViews.views(process.sessionId),
    );
    this.sessionDone.recoverPendingDone(process);
    this.onProcessInventoryChanged?.();

    const ownership = sessionOwnershipFromProcess(process);

    // Emit session created event for new sessions
    if (isNewSession) {
      this.events.emitSessionCreated(process, ownership);
      this.events.scheduleInitialSessionReconciliation(
        process.sessionId,
        process.projectId,
      );
    }

    // Emit ownership change event
    this.events.emitOwnershipChange(
      process.sessionId,
      process.projectId,
      ownership,
    );

    // Emit initial agent activity (process starts in in-turn state)
    if (
      process.state.type === "in-turn" ||
      process.state.type === "waiting-input"
    ) {
      this.events.emitProcessActivity(process);
    }

    // Emit worker activity after registering (new worker added)
    this.events.emitWorkerActivity();
  }

  private assertSessionSandboxSettings(
    modelSettings: ModelSettings | undefined,
  ): void {
    if (modelSettings?.computerControl)
      throw new Error(RETIRED_COMPUTER_CONTROL_ERROR);
    const error = getSessionSandboxSettingsError(
      modelSettings?.sandboxLevel,
      modelSettings?.recapMode,
    );
    if (error) {
      throw new Error(error);
    }
  }

  private assertProcessSandboxMatches(
    process: Process,
    modelSettings: ModelSettings | undefined,
  ): void {
    const requested = modelSettings?.sandboxLevel ?? "none";
    const effective = process.sandboxEnforcement?.effective ?? "none";
    const stateKeyChanged =
      requested === "project-write" &&
      modelSettings?.sandboxStateKey !== undefined &&
      modelSettings.sandboxStateKey !== process.sandboxStateKey;
    const requestedNetworkFirewall =
      requested === "project-write" &&
      modelSettings?.sandboxNetworkFirewall !== false;
    const effectiveNetworkFirewall =
      effective === "project-write" &&
      process.sandboxEnforcement?.networkFirewall !== false;
    const networkFirewallChanged =
      requestedNetworkFirewall !== effectiveNetworkFirewall;
    if (requested !== effective || stateKeyChanged || networkFirewallChanged) {
      throw new Error(
        "The live process does not match this session's settled sandbox configuration.",
      );
    }
  }

  private unregisterProcess(process: Process): void {
    // The provider owner ends the lease. Controller detach must preserve it.
    this.agentAccess.forgetProcess(process.id);
    this.instructionSessions.delete(process);
    this.assertProviderOwnershipSettled(process, "unregister");
    this.observer.forgetProcess(process.id);
    this.compaction.forgetProcess(process.id);
    this.cacheMissBillingMonitor.forgetProcess(process.id);
    this.tokenUsageRecorder.forgetProcess(process);
    this.activationCoordinator.discardProcess(process);
    this.recaps.forgetProcess(process.id);
    this.patientQueues.forgetProcess(process.id);
    if (!this.processes.has(process.id)) {
      return;
    }

    const log = getLogger();
    const durationMs = Date.now() - process.startedAt.getTime();
    log.info(
      {
        event: "session_unregistered",
        sessionId: process.sessionId,
        processId: process.id,
        projectId: process.projectId,
        durationMs,
        finalState: process.state.type,
        terminationReason: process.terminationReason,
      },
      `Session unregistered: ${process.sessionId} after ${durationMs}ms (reason: ${process.terminationReason ?? process.state.type})`,
    );

    // Capture process info for terminated list before deleting
    const terminatedInfo = process.getInfo();
    terminatedInfo.state = "terminated"; // Override state since process may have been forcefully aborted
    terminatedInfo.terminatedAt = new Date().toISOString();
    if (process.terminationReason) {
      terminatedInfo.terminationReason = process.terminationReason;
    }
    this.stoppedProcesses.addTerminatedProcess(terminatedInfo);

    this.processes.delete(process.id);
    this.onProcessInventoryChanged?.();

    // Delete all session ID mappings that point to this process
    // This handles both temp and real session IDs
    for (const [sessionId, processId] of this.sessionToProcess.entries()) {
      if (processId === process.id) {
        this.sessionToProcess.delete(sessionId);
      }
    }

    this.events.emitOwnershipChange(
      process.sessionId,
      process.projectId,
      sessionOwnershipAfterProcess(process),
    );

    // Emit agent activity change to notify clients that this session is no longer running
    // This is needed for real-time updates (e.g., AgentsNavItem indicator)
    this.events.emitAgentActivityChange(
      process.sessionId,
      process.projectId,
      "idle",
    );

    // Emit worker activity after unregistering (worker removed)
    this.events.emitWorkerActivity();

    // Process queue when a worker becomes available
    void this.processQueue();
  }

  // ============ Worker Pool Methods ============

  private isAtCapacity(): boolean {
    if (this.maxWorkers <= 0) return false; // 0 = unlimited
    return this.processes.size >= this.maxWorkers;
  }

  private isAtCreationCapacity(): boolean {
    return (
      this.pendingCreationStarts >= 16 ||
      (this.maxWorkers > 0 &&
        this.processes.size + this.pendingCreationStarts >= this.maxWorkers)
    );
  }

  /**
   * Find a preemptable worker (idle longer than threshold).
   * Returns the worker that has been idle longest.
   * Does not preempt workers waiting for input.
   */
  private findPreemptableWorker(): Process | undefined {
    return longestIdleWorker(
      this.processes.values(),
      this.idlePreemptThresholdMs,
    );
  }

  /**
   * Preempt an idle worker to make room for a new request.
   */
  private async preemptWorker(process: Process): Promise<void> {
    await process.abort();
    this.unregisterProcess(process);
  }

  private processQueue(): Promise<void> {
    return processWorkerLaunchQueue({
      queue: this.workerQueue,
      eventBus: this.eventBus,
      isAtCreationCapacity: () => this.isAtCreationCapacity(),
      dispatchSavedSession: (fence, authorize) =>
        this.dispatchSavedSession(fence, authorize),
      startSession: (...args) => this.startSessionInternal(...args),
      activation: this.activationCoordinator,
      getProcessForSession: (id) => this.getProcessForSession(id),
      settleProviderSessionId: (process, id) =>
        this.settleProviderSessionId(process, id),
    });
  }

  /** Starts a provider after the caller has checked worker capacity. */
  private async startSessionInternal(
    projectPath: string,
    projectId: UrlProjectId,
    message: UserMessage,
    resumeSessionId?: string,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
    retryProviderStartupFailure = false,
    requireProviderSessionId = false,
    authorizeResume?: () => void | Promise<void>,
  ): Promise<Process> {
    const resolved = resumeSessionId
      ? await this.activationCoordinator.resolveColdLaunchSettings(
          projectId,
          resumeSessionId,
          permissionMode,
          modelSettings,
        )
      : { permissionMode, modelSettings };
    assertProviderSupported(resolved.modelSettings?.providerName);
    const provider = this.resolveProvider(resolved.modelSettings);
    if (!provider) throw new Error("Requested provider is not available");

    const managed = resumeSessionId
      ? await this.hostedSavedLaunch(resumeSessionId)
      : undefined;
    if (
      resumeSessionId &&
      resolved.modelSettings?.resumeMode === "compact-first"
    ) {
      if (managed)
        throw new Error("Saved hosted creation requires retained-owner resume");
      return this.startCompactFirstProviderResume(
        projectPath,
        projectId,
        message,
        resumeSessionId,
        resolved.permissionMode,
        resolved.modelSettings,
        provider,
      );
    }
    if (managed && provider.runtimeOwner !== "host")
      throw new Error("Saved creation cannot replace its hosted owner");

    return this.startProviderSession(
      projectPath,
      projectId,
      message,
      resumeSessionId,
      resolved.permissionMode,
      resolved.modelSettings,
      provider,
      retryProviderStartupFailure,
      requireProviderSessionId,
      managed,
      undefined,
      authorizeResume,
    );
  }

  // ============ Public Queue Methods ============

  /**
   * Cancel a queued request.
   * @returns true if cancelled, false if not found
   */
  cancelQueuedRequest(queueId: string): boolean {
    const fence = this.workerQueue.findById(queueId)?.creationFence;
    if (fence) {
      const store = this.sessionMetadataService!.creations;
      try {
        const saved = store.assertCurrent(fence);
        if (["saved", "queued"].includes(saved.attempt.state)) {
          store.failBeforeEffects(fence, "cancelled");
        }
      } catch (error) {
        if (!(error instanceof StaleCreationAttempt)) throw error;
      }
    }
    return this.workerQueue.cancel(queueId);
  }

  /**
   * Get info about all queued requests.
   */
  getQueueInfo(): QueuedRequestInfo[] {
    return this.workerQueue.getQueueInfo();
  }

  /**
   * Get position for a specific queue entry.
   */
  getQueuePosition(queueId: string): number | undefined {
    return this.workerQueue.getPosition(queueId);
  }

  /**
   * Get current worker count and capacity info.
   */
  getWorkerPoolStatus(): {
    activeWorkers: number;
    maxWorkers: number;
    queueLength: number;
  } {
    return {
      activeWorkers: this.processes.size,
      maxWorkers: this.maxWorkers,
      queueLength: this.workerQueue.length,
    };
  }
}
