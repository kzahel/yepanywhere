import { processWorkerLaunchQueue } from "./session-worker-launches.js";
import type { InstructionLaunchDeps } from "./instruction-launch-options.js";
import { assertProviderSupported } from "../sdk/providers/unsupported-provider.js";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import {
  IdleWorkerReclaimer,
  longestIdleWorker,
} from "./idle-worker-reclaim.js";
import { DrainingHostTransition } from "./draining-host-transition.js";
import { whilePreparingInput } from "./input-preparation.js";
import {
  DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES,
  type ProviderName,
  type ProviderRuntimeStatus,
  type RecapMode,
  type SyntheticSessionBoundaryCommand,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { DEFAULT_IDLE_TIMEOUT_MS } from "../defaults.js";
import { getLogger } from "../logging/logger.js";
import type {
  EffectiveSessionLaunchSettingsValue,
  SessionMetadataService,
} from "../metadata/index.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { NotificationService } from "../notifications/index.js";
import { getProjectName } from "../projects/paths.js";
import {
  getSessionSandboxSettingsError,
  openClaudeSandboxTranscriptDirectory,
} from "../session-sandbox.js";
import { getProvider } from "../sdk/providers/index.js";
import { SessionTokenUsageRecorder } from "../auth/SessionTokenUsageRecorder.js";
import { CacheMissBillingMonitor } from "../services/CacheMissBillingMonitor.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import { SessionViewRegistry } from "../services/SessionViewRegistry.js";
import type {
  AgentProvider,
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
import type { Process } from "./Process.js";
import {
  SessionDoneCoordinator,
  type SessionDoneResult,
} from "./SessionDoneCoordinator.js";
import {
  SessionActivationCoordinator,
  type SessionReactivationOptions,
  restartConfiguredProcess,
} from "./SessionActivationCoordinator.js";
import type { SuccessorLaunchOverrides } from "./sessionLaunchInheritance.js";
import {
  type QueuedRequestInfo,
  type QueuedResponse,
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
import {
  disableSessionAutoResume,
  requestSessionBoundaryAndAbort,
  type SessionBoundaryStopResult,
} from "./session-boundary-stop.js";
import {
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
  probeLongSilentProcesses,
  terminateStaleProcesses,
} from "./silent-process-checks.js";
import { ProviderSessionLauncher } from "./ProviderSessionLauncher.js";
import {
  SavedCreationDispatcher,
  notifyImmediateStart,
} from "./SavedCreationDispatcher.js";
import {
  SessionResumeCoordinator,
  type LiveDeliveryOutcome,
} from "./SessionResumeCoordinator.js";
import {
  assertSessionSandboxSettings,
  newSessionSandboxOptions,
} from "./settled-session-launch.js";

export type { SessionCopyResult } from "./session-copy-types.js";

export {
  SessionConfigurationConflictError,
  type SessionReactivationOptions,
  type SessionReactivationOverrides,
} from "./SessionActivationCoordinator.js";
import { listedProjectId } from "../metadata/session-working-project.js";

/** How often to check for stale processes (60 seconds) */
const STALE_CHECK_INTERVAL_MS = 60 * 1000;

const LIVENESS_PROBE_CHECK_INTERVAL_MS = 30 * 1000;

const DEFAULT_INTERRUPT_TIMEOUT_MS = 2000;

export { RetryableSessionLaunchError } from "./session-worker-launches.js";

export type { SessionDoneResult };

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
  private readonly creations: SavedCreationDispatcher;
  private readonly launcher: ProviderSessionLauncher;
  private readonly resumes: SessionResumeCoordinator;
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
  private defaultPermissionMode: PermissionMode;
  private eventBus?: EventBus;
  private maxWorkers: number;
  private idlePreemptThresholdMs: number;
  private readonly hostTransition: DrainingHostTransition;
  private workerQueue: WorkerQueue;
  private onProcessInventoryChanged?: () => void;
  private onSuccessfulProviderSession?: OnSuccessfulProviderSessionCallback;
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
  private cacheMissBillingMonitor: CacheMissBillingMonitor;
  private tokenUsageRecorder: SessionTokenUsageRecorder;
  private livenessProbeTimer: ReturnType<typeof setInterval>;
  private agentAuthRouter?: AgentAuthRouter;
  private idleHold?: (sessionId: string) => boolean;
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
    this.defaultPermissionMode = options.defaultPermissionMode ?? "default";
    this.eventBus = options.eventBus;
    this.maxWorkers = options.maxWorkers ?? 0; // 0 = unlimited
    this.idlePreemptThresholdMs =
      options.idlePreemptThresholdMs ?? DEFAULT_IDLE_PREEMPT_THRESHOLD_MS;
    this.workerQueue = new WorkerQueue({
      eventBus: options.eventBus,
      maxQueueSize: options.maxQueueSize,
    });
    this.onProcessInventoryChanged = options.onProcessInventoryChanged;
    this.onSuccessfulProviderSession = options.onSuccessfulProviderSession;
    this.onSessionSummary = options.onSessionSummary;
    this.recoverSessionLaunchSettings = options.recoverSessionLaunchSettings;
    this.resolveNativeSessionSource = options.resolveNativeSessionSource;
    this.getPromptCacheKeepaliveSettings =
      options.getPromptCacheKeepaliveSettings;
    this.sessionInput = options.sessionInput;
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
        assertSessionSandboxSettings(settings),
      restartProcess: (process, projectPath, mode, settings) =>
        restartConfiguredProcess(
          process,
          settings,
          this.resolveProvider(settings),
          {
            requiresRetainedOwner: () =>
              this.creations.isSavedHostedSession(process.sessionId) ||
              this.creations.requiresRetainedHostedRuntime(
                process.sessionId,
                settings,
              ),
            hasNativeSource: async (provider) =>
              !!(
                await this.launcher.providerResumeAddress(
                  process.sessionId,
                  projectPath,
                  provider,
                )
              )?.source,
            restartRefused: () =>
              new SessionMessageRejectedError(
                "Saved hosted session cannot replace its provider owner for configuration",
              ),
            assertSettings: () => assertSessionSandboxSettings(settings),
            start: (provider) => {
              this.unregisterProcess(process);
              return this.launcher.createProviderSession(
                projectPath,
                process.launchProjectId,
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
      pendingCreationStarts: () => this.creations.pendingStarts,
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
        newSessionSandboxOptions(
          {
            sessionMetadataService: this.sessionMetadataService,
            getLimitedUserInstructions: this.getLimitedUserInstructions,
            sandboxStateRoot: this.sandboxStateRoot,
          },
          ...args,
        ),
      coalesceCreation: (purpose, fence, start) =>
        this.creations.coalesceCreation(purpose, fence, start),
      runCreationAttempt: (fence, execute) =>
        this.creations.runCreationAttempt(fence, execute),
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
    this.creations = new SavedCreationDispatcher({
      sessionMetadataService: this.sessionMetadataService,
      creationAttachments: options.creationAttachments,
      getLimitedUserInstructions: this.getLimitedUserInstructions,
      sandboxStateRoot: this.sandboxStateRoot,
      processes: this.processes,
      workerQueue: this.workerQueue,
      maxWorkers: this.maxWorkers,
      defaultPermissionMode: this.defaultPermissionMode,
      resolveProvider: (settings) => this.resolveProvider(settings),
      startProviderSession: (...args) =>
        this.launcher.startProviderSession(...args),
      findPreemptableWorker: () => this.findPreemptableWorker(),
      preemptWorker: (process) => this.preemptWorker(process),
      emitWorkerActivity: () => this.events.emitWorkerActivity(),
      processQueue: () => this.processQueue(),
    });
    this.launcher = new ProviderSessionLauncher({
      sessionMetadataService: this.sessionMetadataService,
      eventBus: this.eventBus,
      agentAuthRouter: this.agentAuthRouter,
      getAgentApiAccess: options.getAgentApiAccess,
      agentSessionsWithoutMcp: options.agentSessionsWithoutMcp,
      getClaudeSteerBackgroundBashSettings:
        options.getClaudeSteerBackgroundBashSettings,
      getLimitedUserInstructions: this.getLimitedUserInstructions,
      getSessionChildEnv: options.getSessionChildEnv,
      resolveNativeSessionSource: this.resolveNativeSessionSource,
      sandboxStateRoot: this.sandboxStateRoot,
      sessionInput: options.sessionInput,
      sessionQueuePersistenceService: options.sessionQueuePersistenceService,
      toolResultMediaStore: options.toolResultMediaStore,
      processes: this.processes,
      provider: this.provider,
      defaultPermissionMode: this.defaultPermissionMode,
      projectDisplayName: options.projectDisplayName ?? getProjectName,
      instructionOptions: this.instructionOptions,
      instructionSessions: this.instructionSessions,
      idleReclaimer: new IdleWorkerReclaimer({
        processes: this.processes,
        minIdleMs: this.idlePreemptThresholdMs,
      }),
      activation: this.activationCoordinator,
      agentAccess: this.agentAccess,
      observer: this.observer,
      terminalStatuses: this.terminalStatuses,
      configureIdleReap: (process, apiTimeout) => {
        process.configureIdleReap(
          apiTimeout,
          (since) =>
            apiTimeout === "cache" || options.getIdleReapAtCacheExpiry?.()
              ? this.cacheMissBillingMonitor.idleCacheDeadline(process, since)
              : undefined,
          this.idleTimeoutMs,
        );
      },
      resolveProvider: (settings) => this.resolveProvider(settings),
      hostedSavedLaunch: (sessionId) =>
        this.creations.hostedSavedLaunch(sessionId),
      shouldRetainIdleProcess: (sessionId) =>
        this.shouldRetainIdleProcess(sessionId),
      isAutomationPausedUntilUserTurn: (sessionId) =>
        this.isAutomationPausedUntilUserTurn(sessionId),
      registerProcess: (process, isNewSession) =>
        this.registerProcess(process, isNewSession),
      unregisterProcess: (process) => this.unregisterProcess(process),
    });
    this.resumes = new SessionResumeCoordinator({
      sessionMetadataService: this.sessionMetadataService,
      agentAuthRouter: this.agentAuthRouter,
      activation: this.activationCoordinator,
      hostTransition: this.hostTransition,
      workerQueue: this.workerQueue,
      creations: this.creations,
      launcher: this.launcher,
      getProcessForSession: (sessionId) => this.getProcessForSession(sessionId),
      resolveProvider: (settings) => this.resolveProvider(settings),
      assertProviderOwnershipSettled: (process, action) =>
        this.assertProviderOwnershipSettled(process, action),
      unregisterProcess: (process) => this.unregisterProcess(process),
      isAtCapacity: () => this.isAtCapacity(),
      findPreemptableWorker: () => this.findPreemptableWorker(),
      preemptWorker: (process) => this.preemptWorker(process),
      resumeSession: (...args) => this.resumeSession(...args),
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

  private resolveProvider(modelSettings?: ModelSettings): AgentProvider | null {
    if (modelSettings?.executor)
      throw new Error("SSH executors have been removed");
    const providerName = modelSettings?.providerName ?? this.provider?.name;
    if (!providerName) return null;
    if (this.provider?.name === providerName) return this.provider;
    return this.providerDiscoveryEnabled ? getProvider(providerName) : null;
  }

  /** Estimated expiry in epoch milliseconds, even if the cache is already cold. */
  promptCacheExpiresAt(sessionId: string): number | undefined {
    const process = this.getProcessForSession(sessionId);
    return (
      process && this.cacheMissBillingMonitor.promptCacheExpiresAt(process)
    );
  }

  newTaskUsage(process: Process) {
    return this.compaction.newTaskUsage(process);
  }

  compactForNewTask(process: Process): Promise<void> {
    return this.compaction.compactForNewTask(process);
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

  /** Coalesce concurrent ingress retries while this controller owns preflight. */
  startSavedSession(
    ...args: Parameters<SavedCreationDispatcher["startSavedSession"]>
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    return this.creations.startSavedSession(...args);
  }

  /** The same eligibility decision is used by ingress adapters and admission. */
  supportsDurableSessionCreation(
    ...args: Parameters<
      SavedCreationDispatcher["supportsDurableSessionCreation"]
    >
  ): boolean {
    return this.creations.supportsDurableSessionCreation(...args);
  }

  async startSession(
    projectPath: string,
    message: UserMessage,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
    launchOptions?: SessionLaunchOptions,
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    assertSessionSandboxSettings(modelSettings);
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
      return this.creations.startAdmittedSession({
        projectId,
        projectPath,
        message,
        permissionMode,
        modelSettings,
        provider,
        launchOptions,
        creation: launchOptions.creation,
      });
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
    const process = await this.launcher.startProviderSession(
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

    await notifyImmediateStart(launchOptions, process, projectId);
    return process;
  }

  /**
   * Reactivate an existing session: spawn a live harness process bound to the
   * session id WITHOUT delivering a user turn. Idempotent: returns the
   * existing live process if the session is already owned.
   */
  reactivateSession(
    requestedProjectPath: string,
    resumeSessionId: string,
    permissionMode?: PermissionMode,
    requestedModelSettings?: ModelSettings,
    options?: SessionReactivationOptions,
  ): Promise<Process> {
    return this.resumes.reactivateSession(
      requestedProjectPath,
      resumeSessionId,
      permissionMode,
      requestedModelSettings,
      options,
    );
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
    ...args: Parameters<SessionResumeCoordinator["resumeOrDeliver"]>
  ): Promise<Process | QueuedResponse | QueueFullResponse> {
    return this.hostTransition.afterMigration(args[0], () =>
      whilePreparingInput(this.getProcessForSession(args[0]), () =>
        this.resumes.resumeOrDeliver(...args),
      ),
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
    worktreeOwner?: UrlProjectId,
  ): Promise<SummaryGenerationResult> {
    return this.copies.generateSummary(providerName, request, worktreeOwner);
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
    ...args: Parameters<SessionResumeCoordinator["configureAndQueue"]>
  ): Promise<LiveDeliveryOutcome> {
    return this.hostTransition.afterMigration(args[0], () =>
      whilePreparingInput(this.getProcessForSession(args[0]), () =>
        this.resumes.configureAndQueue(...args),
      ),
    );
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

  /** Who else may keep an idle process, asked whenever one is due to stop. */
  setIdleHold(idleHold: ((sessionId: string) => boolean) | undefined): void {
    this.idleHold = idleHold;
  }

  private shouldRetainIdleProcess(sessionId: string): boolean {
    if (this.isAutomationPausedUntilUserTurn(sessionId)) {
      return false;
    }
    const process = this.getProcessForSession(sessionId);
    return (
      process?.hasPatientDeferredMessages() === true ||
      this.idleHold?.(sessionId) === true
    );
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
      isAtCreationCapacity: () => this.creations.isAtCreationCapacity(),
      dispatchSavedSession: (fence, authorize) =>
        this.creations.dispatchSavedSession(fence, authorize),
      startSession: (...args) => this.launcher.startSessionInternal(...args),
      activation: this.activationCoordinator,
      getProcessForSession: (id) => this.getProcessForSession(id),
      settleProviderSessionId: (process, id) =>
        this.launcher.settleProviderSessionId(process, id),
    });
  }

  // ============ Public Queue Methods ============

  /**
   * Cancel a queued request.
   * @returns true if cancelled, false if not found
   */
  cancelQueuedRequest(queueId: string): boolean {
    this.creations.cancelQueuedCreation(queueId);
    return this.workerQueue.cancel(queueId);
  }

  /**
   * Get info about all queued requests.
   */
  getQueueInfo(): QueuedRequestInfo[] {
    return this.workerQueue.getQueueInfo().map((request) => ({
      ...request,
      projectId: listedProjectId(
        this.sessionMetadataService,
        request.projectId,
      ),
    }));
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
