import {
  type AgentSessionPublisherOptions,
  AgentSessionPublisher,
} from "./agent-session-publisher.js";
import {
  type ProcessTeardownOptions,
  ProcessTeardown,
} from "./process-teardown.js";
import { ProcessTurnBoundary } from "./process-turn-boundary.js";
import { ProviderMessageStream } from "./provider-message-stream.js";
import { describeProcess } from "./process-info.js";
import type { InputPlacement } from "./input-order.js";
import { ProviderRuntimeStatusTracker } from "./provider-runtime-status-tracker.js";
import { ProcessLifecycleState } from "./process-lifecycle-state.js";
import { ProcessLiveTranscript } from "./process-live-transcript.js";
import { type ProcessRecapOptions, ProcessRecaps } from "./process-recaps.js";
import {
  type ProviderCommandCatalogOptions,
  ProviderCommandCatalog,
} from "./provider-command-catalog.js";
import {
  type ProcessModelOptions,
  ProcessModelSelection,
} from "./process-model-selection.js";
import {
  type ProcessEffortOptions,
  ProcessEffortControl,
} from "./process-effort-control.js";
import { ProcessToolApprovals } from "./process-tool-approvals.js";
import { ProcessInputAdmission } from "./process-input-admission.js";
import {
  type ProcessInputOptions,
  ProcessInputDelivery,
} from "./process-input-delivery.js";
import { ProcessDeferredQueue } from "./process-deferred-queue.js";
import type {
  PendingYaCommand,
  PendingYaCommands,
} from "./pending-ya-commands.js";
import { PromptCacheKeepalive } from "./prompt-cache-keepalive.js";
import {
  type ProviderLivenessOptions,
  ProviderLivenessTracker,
} from "./provider-liveness-tracker.js";
import { NativeSessionBinding } from "./native-session-binding.js";
import { PatientQueuePersistence } from "./patient-queue-persistence.js";
import { randomUUID } from "node:crypto";
import type {
  ContextBreakdown,
  DurableRecapMessage,
  ConversationContextTurn,
  DurableLocalCommandMessage,
  EffortLevel,
  ModelInfo,
  PermissionRules,
  PromptSuggestionMode,
  ProviderName,
  ProviderRuntimeStatus,
  RecapMode,
  McpAppProviderRequest,
  SessionLivenessSnapshot,
  SessionQueuedMessageSummary,
  SessionQueuedYaCommand,
  SessionSandboxEnforcement,
  BusyComposerDefaultAction,
  SlashCommand,
  ThinkingConfig,
  UserQuestionAnswers,
  UrlProjectId,
  NativeSessionId,
  YaSessionId,
} from "@yep-anywhere/shared";
import { DEFAULT_IDLE_TIMEOUT_MS } from "../defaults.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import {
  getProjectName,
  type ProjectDisplayNameResolver,
} from "../projects/paths.js";
import type { AgentMessageQueue } from "../sdk/messageQueue.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import {
  ProcessViewerLifecycle,
  type ProcessViewerLifecycleOptions,
} from "./ProcessViewerLifecycle.js";
import type {
  AgentProvider,
  PromptCacheRefreshResult,
} from "../sdk/providers/types.js";
import { coalesceStreamingSnapshots } from "../sdk/providers/streaming-snapshot-coalescing.js";
import type {
  PermissionMode,
  ProviderCommandResult,
  ProviderRetentionRead,
  ProviderRetentionSnapshot,
  SDKMessage,
  ToolApprovalResult,
  UserMessage,
} from "../sdk/types.js";
import type { LivenessProbeResult } from "./liveness.js";
import { isPreparingInput } from "./input-preparation.js";
import type {
  InputRequest,
  ProcessAbortResult,
  ProcessInfo,
  ProcessOptions,
  ProcessState,
  RecapRequestResult,
} from "./types.js";

/** Synchronous control-plane boundary; unconfirmed deltas do no store work. */
export interface ManagedProcessIdentity {
  readonly sessionId: YaSessionId;
  /** Persist/validate native evidence before making it observable. */
  bindNative(id: NativeSessionId): void;
  /** Recheck the durable attempt before accepting another user turn. */
  assertInputAdmission(): void;
  /** Provider-confirmed input ids, rather than local queue pulls. */
  observeProviderInput(uuid: string): void;
  /** Close unconfirmed startup ownership when its provider iterator ends. */
  ownerExited?(): void;
}

export interface ProcessConstructorOptions
  extends ProcessOptions,
    ProviderLivenessOptions,
    ProcessRecapOptions,
    ProviderCommandCatalogOptions,
    ProcessModelOptions,
    ProcessEffortOptions,
    ProcessInputOptions,
    AgentSessionPublisherOptions,
    ProcessTeardownOptions {
  /** Opt-in permanent YA identity. Retained callers keep their remap contract. */
  managedIdentity?: ManagedProcessIdentity;
  /** Provider-owned message queue, shared by real and scripted providers. */
  queue: AgentMessageQueue;
  /**
   * Canonical session id the provider reported in an earlier server
   * generation. A reattached reload-safe runtime never replays that init
   * message, so provider identity settles at construction instead.
   */
  initializedSessionId?: string;
  initialSteering?: import("@yep-anywhere/shared").ProviderSteeringState;
  /** Return true when an idle process should stay owned for an explicit feature. */
  shouldRetainIdleProcess?: (sessionId: string) => boolean;
  /** Names the project in `getInfo()`; defaults to the path's name. */
  projectDisplayName?: ProjectDisplayNameResolver;
  /** Files a worktree's sessions under the project that owns it. */
  listedProjectId?: (projectId: UrlProjectId) => UrlProjectId;
  /** Terminal provider incident retained by Supervisor across process reaping. */
  initialProviderRuntimeStatus?: ProviderRuntimeStatus;
  /** No-viewer period retained by a reload-safe runtime owner. */
  getRuntimeUnviewedSinceFn?: () => Date | undefined;
  /** Publish first/last viewer transitions to a reload-safe runtime owner. */
  setRuntimeViewerPresenceFn?: (hasViewers: boolean) => void | Promise<void>;
  /** Provider no-context-pollution prompt-cache refresh action. */
  refreshPromptCacheFn?: (options: {
    sessionId: string;
  }) => Promise<PromptCacheRefreshResult>;
  onPromptCacheRefreshed?: (sessionId: string) => void;
  /** Durable YA automation pause owned by session metadata. */
  isAutomationPaused?: () => boolean;
  appendConversationContextFn?: (
    turns: ConversationContextTurn[],
  ) => Promise<boolean>;
  /** Serves MCP App views through the provider's MCP connections. */
  mcpAppRequestFn?: (request: McpAppProviderRequest) => Promise<unknown>;
  /** Function to get supported models (SDK 0.2.7+) */
  supportedModelsFn?: () => Promise<ModelInfo[]>;
  /** Function to break down the live context window by category */
  getContextBreakdownFn?: () => Promise<ContextBreakdown>;
  /**
   * Dispatch a provider-native slash command out-of-band (e.g. Codex
   * `/compact` → `thread/compact/start`). Returns `{ handled: false }` when the
   * command should fall back to normal turn delivery.
   */
  runProviderCommandFn?: (
    command: string,
    argument?: string,
  ) => Promise<ProviderCommandResult>;
  /**
   * Whether this provider starts its session only when the first message
   * arrives, so waiting for its session id before delivering input would wait
   * for an event that message itself has to trigger.
   */
  providerInitializesOnFirstMessage?: boolean;
  /** How this process should request native prompt suggestions. */
  promptSuggestionMode?: PromptSuggestionMode;
  /** Durable store for long-lived patient queued messages. */
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  /** Materializes image-bearing tool results before replay or emission. */
  toolResultMediaStore?: ToolResultMediaStore;
}

export class Process {
  readonly id: string;
  private readonly _sessionId: string;
  readonly projectPath: string;
  /** The project named at launch: where a restart runs, whatever lists it. */
  readonly launchProjectId: UrlProjectId;
  private readonly listedProjectId: ProcessConstructorOptions["listedProjectId"];
  private readonly projectDisplayName: ProjectDisplayNameResolver;
  readonly startedAt: Date;
  readonly provider: ProviderName;
  readonly model: string | undefined;
  readonly sandboxEnforcement: SessionSandboxEnforcement | undefined;
  readonly sandboxStateKey: string | undefined;
  readonly sandboxProjectPath: string | undefined;
  /**
   * The same-session rewind record this launch's truncating resume applied,
   * until the provider either accepts it (first successful turn) or refuses
   * it (topics/session-rewind.md). Set by the supervisor at launch.
   */
  appliedRewindRecordId: string | undefined;

  private readonly lifecycle: ProcessLifecycleState;
  private readonly runtimeStatus: ProviderRuntimeStatusTracker;
  private readonly transcript: ProcessLiveTranscript;
  private readonly recaps: ProcessRecaps;
  private readonly keepalive: PromptCacheKeepalive;
  private readonly livenessTracker: ProviderLivenessTracker;
  private readonly nativeBinding: NativeSessionBinding;
  private readonly patientPersistence: PatientQueuePersistence;

  private readonly messageQueue: AgentMessageQueue;
  private readonly commands: ProviderCommandCatalog;
  private readonly models: ProcessModelSelection;
  private readonly effortControl: ProcessEffortControl;
  private readonly approvals: ProcessToolApprovals;
  private readonly admission: ProcessInputAdmission;
  private readonly delivery: ProcessInputDelivery;
  private readonly deferred: ProcessDeferredQueue;
  private readonly turns: ProcessTurnBoundary;
  private readonly teardown: ProcessTeardown;
  private readonly agentPublisher: AgentSessionPublisher;
  private readonly stream: ProviderMessageStream;
  private unsubscribeMessageQueue: (() => void) | undefined;
  private liveDeltaSubscriberCount = 0;
  readonly viewerLifecycle: ProcessViewerLifecycle;

  readonly promptSuggestionMode: PromptSuggestionMode;
  private appendConversationContextFn: ProcessConstructorOptions["appendConversationContextFn"];
  private readonly mcpAppRequestFn: ProcessConstructorOptions["mcpAppRequestFn"];

  /** Function to get supported models (SDK 0.2.7+) */
  private supportedModelsFn: (() => Promise<ModelInfo[]>) | null;

  private getContextBreakdownFn: (() => Promise<ContextBreakdown>) | null;
  /** Function to dispatch a provider-native slash command out-of-band. */
  private runProviderCommandFn:
    | ((command: string, argument?: string) => Promise<ProviderCommandResult>)
    | null;
  private readonly providerStartsOnFirstMessage: boolean;
  private readonly managedIdentity: ManagedProcessIdentity | undefined;

  /** Check if underlying CLI process is still alive (undefined = not available). */
  private _isProcessAlive: (() => boolean) | null;

  /** OS PID of the spawned agent child process (supports deferred resolution) */
  private _pidResolver: number | (() => number | undefined) | undefined;
  private _lastKnownPid: number | undefined;
  /** Monotonic marker for delivery intent received before any async priming. */
  private _inputIntentVersion = 0;

  private _compactAtContextPercent: number | undefined;
  private _compactAtContextWindow: number | undefined;
  private _forceYaOrchestratedCompaction: boolean;
  readonly compactAtContextTokenLimit: number | undefined;
  readonly launchCompactPercentOverride: number | undefined;
  /** Configured model endpoint the provider bound this session to at launch. */
  readonly gatewayServiceId: string | undefined;

  constructor(
    sdkIterator: AsyncIterator<SDKMessage>,
    options: ProcessConstructorOptions,
  ) {
    this.id = randomUUID();
    this._sessionId = options.sessionId;
    this.managedIdentity = options.managedIdentity;
    if (
      this.managedIdentity &&
      this.managedIdentity.sessionId !== options.sessionId
    ) {
      throw new Error("Managed process identity differs from its YA session");
    }
    this.projectPath = options.projectPath;
    this.launchProjectId = options.projectId;
    this.listedProjectId = options.listedProjectId;
    this.projectDisplayName = options.projectDisplayName ?? getProjectName;
    this.startedAt = new Date();
    this.lifecycle = new ProcessLifecycleState(
      this,
      options.initialState === "idle"
        ? { type: "idle", since: this.startedAt }
        : { type: "in-turn" },
      this.startedAt,
      {
        beforePublish: (state) =>
          this.viewerLifecycle.observeProcessState(state),
        afterPublish: (state) => {
          this.keepalive.schedule();
          this.deferred.observeStateChange();
          if (state.type === "idle") this.messageQueue.onConsumerIdle?.();
        },
      },
    );

    this.messageQueue = options.queue;
    this.patientPersistence = new PatientQueuePersistence(
      this,
      options.sessionQueuePersistenceService,
    );
    this.transcript = new ProcessLiveTranscript(
      this,
      this.lifecycle,
      () => this.messageQueue.reportsTakenInputs === true,
    );
    this.recaps = new ProcessRecaps(
      this,
      this.lifecycle,
      this.transcript,
      options,
    );
    this.provider = options.provider;
    this.model = options.model;
    this._compactAtContextPercent = options.compactAtContextPercent;
    this._compactAtContextWindow = options.compactAtContextWindow;
    this._forceYaOrchestratedCompaction =
      options.forceYaOrchestratedCompaction === true;
    this.compactAtContextTokenLimit = options.compactAtContextTokenLimit;
    this.launchCompactPercentOverride = options.launchCompactPercentOverride;
    this.gatewayServiceId = options.gatewayServiceId;
    this.sandboxEnforcement = options.sandboxEnforcement;
    this.sandboxStateKey = options.sandboxStateKey;
    this.sandboxProjectPath = options.sandboxProjectPath;
    this.appendConversationContextFn = options.appendConversationContextFn;
    this.mcpAppRequestFn = options.mcpAppRequestFn;
    this.supportedModelsFn = options.supportedModelsFn ?? null;
    this.getContextBreakdownFn = options.getContextBreakdownFn ?? null;
    this._pidResolver = options.pid;
    this.runProviderCommandFn = options.runProviderCommandFn ?? null;
    this.providerStartsOnFirstMessage =
      options.providerInitializesOnFirstMessage === true;
    this._isProcessAlive = options.isProcessAlive ?? null;
    this.livenessTracker = new ProviderLivenessTracker(
      this,
      this.lifecycle,
      () => this.deferred.depth,
      options,
    );
    const isAutomationPaused = options.isAutomationPaused ?? (() => false);
    this.keepalive = new PromptCacheKeepalive(this, {
      refresh: options.refreshPromptCacheFn,
      onRefreshed: options.onPromptCacheRefreshed,
      isAutomationPaused,
      onRetentionChanged: () => this.viewerLifecycle.retentionChanged(),
    });
    this.runtimeStatus = new ProviderRuntimeStatusTracker(
      this.provider,
      this.lifecycle,
      options.initialProviderRuntimeStatus ?? null,
    );
    this.promptSuggestionMode = options.promptSuggestionMode ?? "off";

    this.nativeBinding = new NativeSessionBinding(
      this.managedIdentity,
      options.initializedSessionId,
    );

    const viewerLifecycleOptions: ProcessViewerLifecycleOptions = {
      processId: this.id,
      getProjectId: () => this.projectId,
      getSessionId: () => this._sessionId,
      startedAt: this.startedAt,
      initialState: this.lifecycle.state,
      idleTimeoutMs: options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
      shouldRetainIdleProcess: options.shouldRetainIdleProcess,
      hasPromptCacheKeepaliveLease: () =>
        this.keepalive.hasLease && !isAutomationPaused(),
      getProviderRetention: () => this.getProviderRetentionSnapshot(),
      getLivenessSnapshot: () => this.getLivenessSnapshot(),
      getLiveDeltaSubscriberCount: () => this.liveDeltaSubscriberCount,
      getRuntimeUnviewedSince: options.getRuntimeUnviewedSinceFn,
      setRuntimeViewerPresence: options.setRuntimeViewerPresenceFn,
      isPreparingInput: () =>
        isPreparingInput(this) ||
        this.queueDepth > 0 ||
        this.getPendingInputRequest() !== null ||
        this.hasPendingYaCommand() ||
        this.deferred.hasVolatileMessages(),
      onIdleReap: () => this.teardown.reapIdle(),
    };
    this.viewerLifecycle = new ProcessViewerLifecycle(viewerLifecycleOptions);

    this.commands = new ProviderCommandCatalog(this, options);
    this.models = new ProcessModelSelection(
      this,
      this.lifecycle,
      this.runtimeStatus,
      (interruption) => this.interrupt(interruption),
      options,
    );
    this.effortControl = new ProcessEffortControl(
      this,
      this.lifecycle,
      this.models,
      this.messageQueue,
      {
        finishTransitionToIdle: () => this.turns.finishTransitionToIdle(),
        resumeDeliveryDeadlines: () => this.turns.resumeDeliveryDeadlines(),
        continueAfterTurnBoundary: (refresh) =>
          this.turns.continueAfterTurnBoundary(refresh),
      },
      options,
    );
    this.approvals = new ProcessToolApprovals(
      this,
      this.lifecycle,
      (message) => this.queueMessage(message),
      options,
    );
    this.admission = new ProcessInputAdmission(
      this,
      this.lifecycle,
      this.nativeBinding,
      this.viewerLifecycle,
      this.managedIdentity,
    );
    this.delivery = new ProcessInputDelivery(
      {
        identity: this,
        lifecycle: this.lifecycle,
        transcript: this.transcript,
        messageQueue: this.messageQueue,
        admission: this.admission,
        commands: this.commands,
        nativeBinding: this.nativeBinding,
        configurationHold: this.effortControl.configurationHold,
        approvals: this.approvals,
        resumeRecapsAfterUserTurn: () =>
          this.recaps.resumeRecapsAfterUserTurn(),
        releaseHeldTurnBoundary: () => this.turns.releaseHeldTurnBoundary(),
        observeSteerSettled: () => this.deferred.observeSteerSettled(),
        restoreRefusedInput: (message, error) =>
          this.deferred.handleRejectedPush(message, error),
        restoreJoinedInput: (...args) =>
          this.deferred.restoreJoinedInput(...args),
      },
      options,
    );
    this.deferred = new ProcessDeferredQueue({
      identity: this,
      lifecycle: this.lifecycle,
      admission: this.admission,
      delivery: this.delivery,
      persistence: this.patientPersistence,
      messageQueue: this.messageQueue,
      configurationHold: this.effortControl.configurationHold,
      deferredDelivery: options.deferredDelivery,
      runProviderCommandFn: options.runProviderCommandFn,
      getProviderRetentionSnapshot: () => this.getProviderRetentionSnapshot(),
      isRetainingProviderWork: () => this.isRetainingProviderWork(),
      releaseHeldTurnBoundary: () => this.turns.releaseHeldTurnBoundary(),
      lastSeenAssistantHead: () => this.recaps.lastSeenAssistantHead(),
      transitionToIdle: () => this.turns.transitionToIdle(),
      continueAfterTurnBoundary: () => this.turns.continueAfterTurnBoundary(),
    });

    const unsubYielded = this.messageQueue.subscribeYielded?.((messages) => {
      this.delivery.settleTakenInput(messages);
      this.deferred.observeYieldedMessages(messages);
      this.deferred.compaction.observeTakenInput(messages);
      this.delivery.publishTakenTurn(messages);
    });
    const unsubRejected = this.messageQueue.subscribePushRejected?.(
      (message, error) => this.deferred.handleRejectedPush(message, error),
    );
    this.unsubscribeMessageQueue = () => {
      unsubYielded?.();
      unsubRejected?.();
    };

    this.turns = new ProcessTurnBoundary(
      {
        identity: this,
        lifecycle: this.lifecycle,
        messageQueue: this.messageQueue,
        admission: this.admission,
        approvals: this.approvals,
        delivery: this.delivery,
        deferred: this.deferred,
        effortControl: this.effortControl,
        recaps: this.recaps,
        runtimeStatus: this.runtimeStatus,
        transcript: this.transcript,
        viewerLifecycle: this.viewerLifecycle,
      },
      options,
    );
    this.teardown = this.createTeardown(options);
    this.agentPublisher = new AgentSessionPublisher(this, options);
    this.stream = new ProviderMessageStream(
      {
        identity: this,
        managedIdentity: this.managedIdentity,
        lifecycle: this.lifecycle,
        admission: this.admission,
        agentPublisher: this.agentPublisher,
        approvals: this.approvals,
        commands: this.commands,
        compaction: this.deferred.compaction,
        effortControl: this.effortControl,
        livenessTracker: this.livenessTracker,
        models: this.models,
        nativeBinding: this.nativeBinding,
        recaps: this.recaps,
        runtimeStatus: this.runtimeStatus,
        teardown: this.teardown,
        transcript: this.transcript,
        turns: this.turns,
        viewerLifecycle: this.viewerLifecycle,
      },
      coalesceStreamingSnapshots(sdkIterator),
      options.initialSteering,
      options.toolResultMediaStore?.createMaterializer(
        {
          provider: this.provider,
          projectId: this.launchProjectId,
          projectPath: this.projectPath,
          getSessionId: () => this._sessionId,
        },
        { live: true },
      ),
    );

    // Start processing messages from the SDK
    void this.stream.run();
  }

  private createTeardown(options: ProcessTeardownOptions): ProcessTeardown {
    const process = this;
    return new ProcessTeardown(
      {
        identity: this,
        startedAt: this.startedAt,
        managed: this.managedIdentity !== undefined,
        lifecycle: this.lifecycle,
        admission: this.admission,
        approvals: this.approvals,
        compaction: this.deferred.compaction,
        delivery: this.delivery,
        keepalive: this.keepalive,
        nativeBinding: this.nativeBinding,
        replay: this.transcript.replay,
        runtimeStatus: this.runtimeStatus,
        viewerLifecycle: this.viewerLifecycle,
        get pid() {
          return process.pid;
        },
        get isTerminated() {
          return process.isTerminated;
        },
        abort: () => this.abort(),
        stopObservingInputQueue: () => {
          this.unsubscribeMessageQueue?.();
          this.unsubscribeMessageQueue = undefined;
        },
      },
      options,
    );
  }

  /** The project this session is listed under; it may run in another folder. */
  get projectId(): UrlProjectId {
    return this.listedProjectId?.(this.launchProjectId) ?? this.launchProjectId;
  }

  get sessionId(): string {
    return this._sessionId;
  }

  /** The model in use: what the provider reported, else what was requested. */
  get resolvedModel(): string | undefined {
    return this.models.resolvedModel;
  }

  /**
   * Adopt the provider's resolver for model selections ("opus" →
   * "claude-opus-5-5", from its already-fetched catalog; undefined when it does
   * not know), so the process reports the served model rather than an alias
   * before the next reply.
   */
  useModelResolver(
    resolve: (model: string | undefined) => string | undefined,
  ): void {
    this.models.useModelResolver(resolve);
  }

  /**
   * Current requested YA model id (launch alias, following model switches),
   * the key for per-model settings. Distinct from `resolvedModel` (reported).
   */
  get requestedModel(): string | undefined {
    return this.models.requestedModel;
  }

  /** Context window size reported by SDK (from result message modelUsage) */
  get contextWindow(): number | undefined {
    return this.models.contextWindow;
  }

  get assistantActivityVersion(): number {
    return this.stream.assistantActivityVersion;
  }

  get inputIntentVersion(): number {
    return this._inputIntentVersion;
  }

  noteInputIntent(): void {
    this._inputIntentVersion += 1;
  }

  get userTurnVersion(): number {
    return this.delivery.userTurnVersion;
  }

  get state(): ProcessState {
    return this.lifecycle.state;
  }

  /** When the last SDK message was received (for staleness detection) */
  get lastMessageTime(): Date {
    return this.livenessTracker.lastMessageTime;
  }

  /** Last real provider message, or null before this Process observes one. */
  get lastProviderMessageTime(): Date | null {
    return this.livenessTracker.lastProviderMessageTime;
  }

  /** Last provider content receipt, excluding command/configuration telemetry. */
  get lastProviderContentTime(): Date | null {
    return this.livenessTracker.lastProviderContentTime;
  }

  get lastPromptCacheRefreshTime(): Date | null {
    return this.keepalive.lastRefreshAt;
  }

  /**
   * Check if the underlying CLI process is still alive.
   * Returns true if alive, false if dead, undefined if liveness check is unavailable.
   */
  get isProcessAlive(): boolean | undefined {
    return this._isProcessAlive?.();
  }

  /**
   * Steer or queue, as the user's most recent send during a running turn
   * chose; undefined before any. Other senders follow it on the user's behalf.
   */
  get lastBusySendAction(): BusyComposerDefaultAction | undefined {
    return this.delivery.lastBusySendAction;
  }

  /** Record the choice a human send made; internal re-deferrals do not. */
  noteBusySendAction(message: UserMessage): void {
    this.delivery.noteBusySendAction(message);
  }

  get canProbeLiveness(): boolean {
    return this.livenessTracker.canProbe;
  }

  get canSteer(): boolean {
    return this.delivery.canSteer;
  }

  get lastLivenessProbe(): LivenessProbeResult | null {
    return this.livenessTracker.lastProbe;
  }

  get liveness(): SessionLivenessSnapshot {
    return this.getLivenessSnapshot();
  }

  get recapMode(): RecapMode {
    return this.recaps.recapMode;
  }

  get recapAfterSeconds(): number {
    return this.recaps.recapAfterSeconds;
  }

  get isRecapPausedUntilUserTurn(): boolean {
    return this.recaps.isPausedUntilUserTurn;
  }

  pauseRecapsUntilUserTurn(): void {
    this.recaps.pauseRecapsUntilUserTurn();
  }

  resumeRecapsAfterUserTurn(): void {
    this.recaps.resumeRecapsAfterUserTurn();
  }

  get helperSideModel(): string {
    return this.recaps.helperSideModel;
  }

  setRecapConfig(config: Parameters<ProcessRecaps["setRecapConfig"]>[0]): void {
    this.recaps.setRecapConfig(config);
  }

  /** Snapshot of recent assistant text used as context for a recap. */
  getRecentAssistantText(sinceMs?: number | null): string[] {
    return this.recaps.getRecentAssistantText(sinceMs);
  }

  getNativeRecapSince(
    sinceMs?: number | null,
  ): ReturnType<ProcessRecaps["getNativeRecapSince"]> {
    return this.recaps.getNativeRecapSince(sinceMs);
  }

  waitForNativeRecapSince(
    sinceMs: number | null,
    timeoutMs: number,
  ): ReturnType<ProcessRecaps["waitForNativeRecapSince"]> {
    return this.recaps.waitForNativeRecapSince(sinceMs, timeoutMs);
  }

  /**
   * Run a server-side recap of recent assistant activity and emit it as a
   * synthetic `away_summary` message. The caller (Supervisor) looks up the
   * provider. See topics/recaps.md.
   */
  requestRecap(
    provider: AgentProvider,
    options?: { sinceMs?: number | null },
  ): Promise<RecapRequestResult> {
    return this.recaps.requestRecap(provider, options);
  }

  requestTailedRecapFallback(
    provider: AgentProvider,
    options?: { sinceMs?: number | null },
  ): Promise<RecapRequestResult> {
    return this.recaps.requestTailedRecapFallback(provider, options);
  }

  /** OS PID of the spawned agent child process */
  get pid(): number | undefined {
    const resolved =
      typeof this._pidResolver === "function"
        ? this._pidResolver()
        : this._pidResolver;
    if (resolved !== undefined) {
      this._lastKnownPid = resolved;
    }
    return resolved ?? this._lastKnownPid;
  }

  get queueDepth(): number {
    return this.messageQueue.depth;
  }

  /** Durable ids of queued input that the turn may already have taken. */
  get unansweredQueueIds(): string[] {
    return this.deferred.unansweredQueueIds;
  }

  hasPatientDeferredMessages(): boolean {
    return this.deferred.hasPatientMessages();
  }

  hasVolatileDeferredMessages(): boolean {
    return this.deferred.hasVolatileMessages();
  }

  waitForPatientQueuePersistenceIdle(): Promise<void> {
    return this.patientPersistence.waitForIdle();
  }

  /** Save queued patient messages as paused for the next server; returns count. */
  preservePatientDeferredMessagesForRestart(): Promise<number> {
    return this.deferred.preserveForRestart();
  }

  getProviderRetentionSnapshot(
    ...read: Parameters<ProviderRetentionRead>
  ): ProviderRetentionSnapshot {
    return this.livenessTracker.readProviderRetention(...read);
  }

  /**
   * True when the process has settled to idle but the provider keeps background
   * work alive (tasks, session crons, Codex subagents). Such a session is active
   * — liveness reports it as "verified-waiting-provider" — so inbox/sidebar
   * surfaces should treat it as "in-turn" rather than idle.
   */
  isRetainingProviderWork(): boolean {
    return (
      this.lifecycle.state.type === "idle" &&
      this.getProviderRetentionSnapshot().retained
    );
  }

  /** Publish a changed snapshot. Returns whether it flipped `retained`: only
   * that affects idle reaping and row activity; the rest is liveness. */
  handleProviderRetentionChanged(): boolean {
    if (!this.livenessTracker.publishRetentionChange()) return false;
    this.viewerLifecycle.retentionChanged();
    return true;
  }

  getLivenessSnapshot(now = new Date()): SessionLivenessSnapshot {
    return this.livenessTracker.getLivenessSnapshot(now);
  }

  probeLiveness(): Promise<LivenessProbeResult | null> {
    return this.livenessTracker.probeLiveness();
  }

  supportsPromptCacheKeepalive(): boolean {
    return this.keepalive.supported;
  }

  registerPromptCacheKeepaliveLease(
    lease: Parameters<PromptCacheKeepalive["register"]>[0],
  ): () => void {
    return this.keepalive.register(lease);
  }

  handleAutomationPauseChanged(): void {
    this.keepalive.automationPauseChanged();
  }

  get permissionMode(): PermissionMode {
    return this.approvals.permissionMode;
  }

  get appliedPermissionMode(): PermissionMode | undefined {
    return this.approvals.appliedPermissionMode;
  }

  get permissions(): PermissionRules | undefined {
    return this.approvals.permissions;
  }

  get modeVersion(): number {
    return this.approvals.modeVersion;
  }

  /**
   * Update the standing permission mode for this process.
   * Increments modeVersion, emits for multi-tab sync, and applies the selected
   * approval policy to requests already waiting for user input.
   */
  setPermissionMode(mode: PermissionMode): void {
    this.approvals.setPermissionMode(mode);
  }

  /**
   * Record the permission mode accepted at a provider turn boundary.
   * This intentionally remains separate from the standing selector value.
   */
  setAppliedPermissionMode(mode: PermissionMode): void {
    this.approvals.setAppliedPermissionMode(mode);
  }

  /** Thinking configuration; undefined means thinking is disabled. */
  get thinking(): ThinkingConfig | undefined {
    return this.effortControl.thinking;
  }

  /** Effort for the next response, including one queued for the turn end. */
  get effort(): EffortLevel | undefined {
    return this.effortControl.effort;
  }

  /** Effort already accepted by the provider, excluding a queued next turn. */
  get appliedEffort(): EffortLevel | undefined {
    return this.effortControl.appliedEffort;
  }

  /** Update thinking config and effort after a dynamic change. */
  updateThinkingConfig(thinking?: ThinkingConfig, effort?: EffortLevel): void {
    this.effortControl.updateThinkingConfig(thinking, effort);
  }

  /** Whether this process supports dynamic thinking mode changes. */
  get supportsThinkingModeChange(): boolean {
    return this.effortControl.supportsThinkingModeChange;
  }

  /** Whether this process can change effort without being restarted. */
  get supportsEffortChange(): boolean {
    return this.effortControl.supportsEffortChange;
  }

  /** Provider service tier (for example Codex "priority"); undefined is Standard. */
  get serviceTier(): string | undefined {
    return this.models.serviceTier;
  }

  /** Whether this process can change service tier without being restarted. */
  get supportsServiceTierChange(): boolean {
    return this.models.supportsServiceTierChange;
  }

  /** Select the service tier for subsequent provider turns. */
  setServiceTier(serviceTier?: string): Promise<boolean> {
    return this.models.setServiceTier(serviceTier);
  }

  get supportsInterrupt(): boolean {
    return this.turns.supportsInterrupt;
  }

  /** Stop this turn while retaining the provider session. */
  interrupt(
    options?: Parameters<ProcessTurnBoundary["interrupt"]>[0],
  ): Promise<boolean> {
    return this.turns.interrupt(options);
  }

  /**
   * Change thinking mode at runtime via the deprecated setMaxThinkingTokens API.
   *
   * @param tokens - Non-zero to enable adaptive thinking, undefined/0 to disable
   * @returns true if the change was applied, false if not supported
   */
  setMaxThinkingTokens(tokens: number | undefined): Promise<boolean> {
    return this.effortControl.setMaxThinkingTokens(tokens);
  }

  get configurationHeld(): boolean {
    return this.effortControl.configurationHold.active;
  }

  setModelAndEffort(
    settings: Parameters<ProcessEffortControl["setModelAndEffort"]>[0],
  ): Promise<boolean> {
    return this.effortControl.setModelAndEffort(settings);
  }

  /** Select effort; during a turn it usually waits for the turn to end. */
  setEffort(effort?: EffortLevel): Promise<boolean> {
    return this.effortControl.setEffort(effort);
  }

  /**
   * Whether this process supports dynamic model listing.
   * Only Claude SDK 0.2.7+ supports this.
   */
  get supportsDynamicModels(): boolean {
    return this.supportedModelsFn !== null;
  }

  /**
   * Whether this process supports dynamic command listing.
   * Only Claude SDK 0.2.7+ supports this.
   */
  get supportsDynamicCommands(): boolean {
    return this.commands.supported;
  }

  get compactAtContextPercent(): number | undefined {
    return this._compactAtContextPercent;
  }

  get compactAtContextWindow(): number | undefined {
    return this._compactAtContextWindow;
  }

  get forceYaOrchestratedCompaction(): boolean {
    return this._forceYaOrchestratedCompaction;
  }

  updateCompactThresholdSettings(options: {
    percent?: number;
    contextWindow?: number;
    forceYaOrchestratedCompaction?: boolean;
  }): void {
    this._compactAtContextPercent = options.percent;
    this._compactAtContextWindow = options.contextWindow;
    this._forceYaOrchestratedCompaction =
      options.forceYaOrchestratedCompaction === true;
  }

  /**
   * Dispatch a provider-native slash command out-of-band instead of delivering
   * it as a user turn. A provider may return local output (Codex `/status` and
   * `/usage`) or start native work (Codex `/compact`). Returns `{ handled:
   * false }` when the provider does not own the command — including every
   * provider that does not implement native dispatch (Claude, etc.) — so the
   * caller can fall back to normal message delivery.
   */
  async runProviderCommand(
    command: string,
    argument?: string,
    options?: {
      tempId?: string;
      persistOutput?: (message: DurableLocalCommandMessage) => Promise<void>;
    },
  ): Promise<ProviderCommandResult> {
    if (this.managedIdentity) {
      const inputError = this.admission.rejectionError();
      if (inputError) return { handled: true, error: inputError };
    }
    if (!this.runProviderCommandFn) {
      return { handled: false };
    }
    if (this.queuedCompactionBlocksInput) {
      return {
        handled: true,
        error: "Queued compaction must settle before another command",
      };
    }
    const result = await this.runProviderCommandFn(command, argument);
    if (result.handled && result.output) {
      await this.transcript.publishLocalNotice(
        {
          content: result.output.summary,
          details: result.output.details,
          tempId: options?.tempId,
          providerCommandText: result.providerCommandText,
        },
        options?.persistOutput,
      );
    }
    return result;
  }

  get supportsNativeCommands(): boolean {
    return this.runProviderCommandFn !== null;
  }

  /** Whether the provider has reported the canonical session id for this run. */
  get providerSessionIdSettled(): boolean {
    return this.nativeBinding.settled;
  }

  /**
   * Whether the provider is still waiting for its first message to start. A
   * native command sent now would be the message that starts it, so it cannot
   * be dispatched out of band ahead of that delivery.
   */
  get awaitingFirstMessageToStart(): boolean {
    return this.providerStartsOnFirstMessage && !this.nativeBinding.settled;
  }

  async appendConversationContext(
    turns: ConversationContextTurn[],
  ): Promise<boolean> {
    if (!this.appendConversationContextFn) return false;
    await this.waitForProviderSessionId();
    return this.appendConversationContextFn(turns);
  }

  get supportsMcpApps(): boolean {
    return this.mcpAppRequestFn !== undefined;
  }

  async mcpAppRequest(request: McpAppProviderRequest): Promise<unknown> {
    if (!this.mcpAppRequestFn) {
      throw new Error("MCP App hosting is unavailable for this session");
    }
    return this.mcpAppRequestFn(request);
  }

  /** Whether this process supports model switching mid-session. */
  get supportsSetModel(): boolean {
    return this.models.supportsSetModel;
  }

  /** Apply a model selection without restarting the provider. */
  setModel(
    model?: string,
    requestedModel: string | null = model ?? null,
  ): Promise<boolean> {
    return this.models.setModel(model, requestedModel);
  }

  /**
   * Get the list of available models from the SDK.
   * Only supported by Claude SDK 0.2.7+.
   *
   * @returns Array of available models, or null if not supported
   */
  async supportedModels(): Promise<ModelInfo[] | null> {
    if (!this.supportedModelsFn) {
      return null;
    }
    return this.supportedModelsFn();
  }

  /**
   * What fills the live context window, by category.
   *
   * @returns The breakdown, or null if this provider cannot report one
   */
  async getContextBreakdown(): Promise<ContextBreakdown | null> {
    if (!this.getContextBreakdownFn) {
      return null;
    }
    return this.getContextBreakdownFn();
  }

  /**
   * Get the list of available slash commands from the SDK.
   * Only supported by Claude SDK 0.2.7+.
   *
   * @returns Array of available commands, or null if not supported
   */
  supportedCommands(): Promise<SlashCommand[] | null> {
    return this.commands.prime();
  }

  primeSupportedCommands(): Promise<SlashCommand[] | null> {
    return this.commands.prime();
  }

  primeSupportedCommandsForMessage(message: UserMessage): Promise<void> {
    return this.commands.primeForMessage(message);
  }

  /**
   * Whether the process has been terminated (either manually or due to error).
   * A terminated process cannot accept new messages.
   */
  get isTerminated(): boolean {
    return this.lifecycle.state.type === "terminated";
  }

  /** A prior provider may still be running, so no replacement may claim this session. */
  get hasUnverifiedProviderOwnership(): boolean {
    return this.viewerLifecycle.hasUnverifiedProviderOwnership;
  }

  /**
   * Get the termination reason if the process was terminated.
   */
  get terminationReason(): string | null {
    if (this.lifecycle.state.type === "terminated") {
      return this.lifecycle.state.reason;
    }
    return null;
  }

  /**
   * Wait for provider init to report its canonical session id. The retained
   * settlement prevents a caller from missing an earlier startup failure.
   */
  waitForProviderSessionId(timeoutMs = 60_000): Promise<string> {
    return this.nativeBinding.wait(timeoutMs);
  }

  getProviderRuntimeStatus(): ProviderRuntimeStatus {
    return this.runtimeStatus.current;
  }

  /**
   * Recent messages for replay to a late-joining client, including in-turn
   * steer echoes kept until their turn ends.
   */
  getMessageHistory(): SDKMessage[] {
    return this.transcript.getMessageHistory();
  }

  /** `getMessageHistory()` with each input where the provider took it. */
  getInputOrderedHistory(): SDKMessage[] {
    return this.transcript.getInputOrderedHistory();
  }

  /** Where an input's echo belongs; undefined leaves it where it was sent. */
  getInputPlacement(id: string): InputPlacement | undefined {
    return this.transcript.getInputPlacement(id);
  }

  /** Replay position of a `getMessageHistory()` entry, if it was buffered. */
  getReplaySeq(message: SDKMessage): number | undefined {
    return this.transcript.getReplaySeq(message);
  }

  /** Replay position of the most recently buffered message (0 before any). */
  getReplayCursor(): number {
    return this.transcript.getReplayCursor();
  }

  /** Text of the message now streaming, or null if none is. */
  getStreamingContent(): { messageId: string; text: string } | null {
    return this.transcript.getStreamingContent();
  }

  /** Keep catch-up text current: append native deltas or replace snapshots. */
  accumulateStreamingText(
    messageId: string,
    text: string,
    mode?: "delta" | "snapshot",
  ): void {
    this.transcript.accumulateStreamingText(messageId, text, mode);
  }

  /** Clear streaming text accumulator (called when stream ends). */
  clearStreamingText(): void {
    this.transcript.clearStreamingText();
  }

  /** Emit a YA-side system message without touching the provider transcript. */
  emitSyntheticSystemMessage(
    subtype: "away_summary",
    content: string,
  ): DurableRecapMessage {
    return this.transcript.emitSyntheticSystemMessage(subtype, content);
  }

  getInfo(): ProcessInfo {
    return describeProcess(this, {
      steering: this.stream.steering,
      projectDisplayName: this.projectDisplayName,
    });
  }

  /**
   * Add initial user message to history without queuing to SDK.
   * Used for real SDK sessions where the initial message is passed directly
   * to the SDK but needs to be in history for SSE replay to late-joining clients.
   *
   * @param message - The user message, including attachments for replay
   * @param uuid - The UUID to use (should match what was passed to SDK)
   * @param tempId - Optional client temp ID for optimistic UI tracking
   */
  addInitialUserMessage(
    message: UserMessage,
    uuid: string,
    tempId?: string,
  ): void {
    this.delivery.addInitialUserMessage(message, uuid, tempId);
  }

  /** Local completion during reload does not mean the hosted provider ended. */
  get isDetachingForServerReload(): boolean {
    return this.viewerLifecycle.isDetachingForServerReload;
  }

  observeApiInputCancelled(listener: (id: string) => void): () => void {
    return this.delivery.observeApiInputCancelled(listener);
  }

  hasAcceptedApiInput(id: string): boolean {
    return this.delivery.hasAcceptedApiInput(id);
  }

  /** Native input consumption, distinct from YA's optimistic user echo. */
  hasConsumedApiInput(id: string): boolean {
    return this.delivery.hasConsumedApiInput(id);
  }

  observeApiInputConsumed(listener: (id: string) => void): () => void {
    return this.delivery.observeApiInputConsumed(listener);
  }

  observeApiInputPushRejected(
    listener: (id: string, error: string, requeued: boolean) => void,
  ): () => void {
    return this.delivery.observeApiInputPushRejected(listener);
  }

  /**
   * Send a message: steer it into the running turn, push it to the
   * provider-owned queue, or defer it behind work that must run first.
   *
   * @returns Object with success status and queue position or error
   */
  queueMessage(
    message: UserMessage,
    options?: { allowSteer?: boolean; composeAnchor?: string | null },
  ): ReturnType<ProcessDeferredQueue["queueMessage"]> {
    return this.deferred.queueMessage(message, options);
  }

  /** Send a message now, after its sender's own input that is still queued. */
  queueMessageInSenderOrder(
    message: UserMessage,
  ): ReturnType<ProcessDeferredQueue["queueMessageInSenderOrder"]> {
    return this.deferred.queueMessageInSenderOrder(message);
  }

  /** When the running turn began, as this server saw it. */
  get turnStartedAt(): Date | null {
    return this.lifecycle.turnStartedAt;
  }

  /** Hold a message, still editable, until a delivery boundary. */
  deferMessage(
    message: UserMessage,
    options?: Parameters<ProcessDeferredQueue["deferMessage"]>[1],
  ): ReturnType<ProcessDeferredQueue["deferMessage"]> {
    return this.deferred.deferMessage(message, options);
  }

  /** Reservation includes failed work until the user cancels it safely. */
  get queuedCompactionBlocksInput(): boolean {
    return this.deferred.compactionBlocksInput;
  }

  /** Show a YA-local command in the queue. It never becomes provider input. */
  queueYaCommand(
    command: Extract<SessionQueuedYaCommand, "done">,
    options?: Parameters<PendingYaCommands["queue"]>[1],
  ): PendingYaCommand {
    return this.deferred.yaCommands.queue(command, options);
  }

  hasPendingYaCommand(command?: SessionQueuedYaCommand): boolean {
    return this.deferred.yaCommands.has(command);
  }

  getPendingYaCommand(
    command: SessionQueuedYaCommand,
  ): PendingYaCommand | undefined {
    return this.deferred.yaCommands.get(command);
  }

  beginPendingYaCommandCompletion(
    command: SessionQueuedYaCommand,
  ): PendingYaCommand | undefined {
    return this.deferred.yaCommands.beginCompletion(command);
  }

  releasePendingYaCommandCompletion(tempId: string): void {
    this.deferred.yaCommands.releaseCompletion(tempId);
  }

  completePendingYaCommand(tempId: string): boolean {
    return this.deferred.yaCommands.complete(tempId);
  }

  /** Cancel a deferred message by its tempId. */
  cancelDeferredMessage(tempId: string): boolean {
    return this.deferred.cancelDeferredMessage(tempId);
  }

  /**
   * Cancel a self-sent steering message that YA has accepted but the provider
   * has not consumed yet. Messages it was joined with are queued again.
   */
  cancelUnconfirmedSteerMessage(
    ...args: Parameters<ProcessInputDelivery["cancelUnconfirmedSteerMessage"]>
  ): boolean {
    return this.delivery.cancelUnconfirmedSteerMessage(...args);
  }

  /** Get a summary of the live deferred queue for canonical server projection. */
  getDeferredQueueSummary(): SessionQueuedMessageSummary[] {
    return this.deferred.getSummary();
  }

  /**
   * Remove all deferred messages so they can be handed to a replacement
   * process after this process is hard-aborted.
   */
  drainDeferredMessages(
    reason: "cancelled" | "promoted" = "promoted",
  ): UserMessage[] {
    return this.deferred.drainDeferredMessages(reason);
  }

  /** Remove every message the provider has not processed, queued or deferred. */
  drainPendingUserMessages(
    reason: "cancelled" | "promoted" = "promoted",
  ): Promise<UserMessage[]> {
    return this.deferred.drainPendingUserMessages(reason);
  }

  /**
   * Re-publish the queue projection to live subscribers. Used when a
   * server-owned entry outside this process (the `/clearloop` job) changes,
   * since the transport re-queries the canonical projection on this event.
   */
  notifyQueueProjectionChanged(yaCommand?: SessionQueuedYaCommand): void {
    this.deferred.notifyQueueProjectionChanged(yaCommand);
  }

  /** The patient entry held at its delivery boundary by a compaction gate. */
  get dueCompactionGate(): { tempId: string; percent: number } | null {
    return this.deferred.dueCompactionGate;
  }

  /** Move a queued entry's compaction gate. */
  setCompactionGate(
    tempId: string,
    state: "pending" | "compacting" | "failed" | "cleared",
    reason?: string,
  ): boolean {
    return this.deferred.setCompactionGate(tempId, state, reason);
  }

  /** Deliver entries whose compaction gate or retained work ended while idle. */
  promoteDeferredAfterCompactionGate(): boolean {
    return this.deferred.promoteDeferredAfterCompactionGate();
  }

  /** Deliver the leading patient group whose quiet interval has elapsed. */
  promoteEligiblePatientDeferredMessages(
    options: Parameters<
      ProcessDeferredQueue["promoteEligiblePatientDeferredMessages"]
    >[0],
  ): ReturnType<
    ProcessDeferredQueue["promoteEligiblePatientDeferredMessages"]
  > {
    return this.deferred.promoteEligiblePatientDeferredMessages(options);
  }

  /** Steer a queued entry, and every one ahead of it, in now. */
  steerQueuedMessagesThrough(
    ...args: Parameters<ProcessDeferredQueue["steerQueuedMessagesThrough"]>
  ): ReturnType<ProcessDeferredQueue["steerQueuedMessagesThrough"]> {
    return this.deferred.steerQueuedMessagesThrough(...args);
  }

  /**
   * Handle tool approval request from SDK's canUseTool callback.
   * This is called by the Supervisor when creating the session.
   */
  handleToolApproval(
    toolName: string,
    input: unknown,
    options: { signal: AbortSignal; permissionMode?: PermissionMode },
  ): Promise<ToolApprovalResult> {
    return this.approvals.handleToolApproval(toolName, input, options);
  }

  /**
   * Respond to a pending input request (tool approval or question). Answers
   * update an AskUserQuestion's input; feedback explains a denial.
   */
  respondToInput(
    requestId: string,
    response: "approve" | "deny",
    answers?: UserQuestionAnswers,
    feedback?: string,
  ): boolean {
    return this.approvals.respondToInput(
      requestId,
      response,
      answers,
      feedback,
    );
  }

  get hasMultiplePendingApprovals(): boolean {
    return this.approvals.pendingCount > 1;
  }

  /** Get the current pending input request (first in queue), if any. */
  getPendingInputRequest(): InputRequest | null {
    return this.approvals.getPendingInputRequest();
  }

  subscribe(
    listener: Parameters<ProcessLifecycleState["subscribe"]>[0],
  ): () => void {
    return this.lifecycle.subscribe(listener);
  }

  hasLiveDeltaSubscribers(): boolean {
    return this.liveDeltaSubscriberCount > 0;
  }

  registerLiveDeltaSubscriber(): () => void {
    this.liveDeltaSubscriberCount += 1;
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.liveDeltaSubscriberCount = Math.max(
        0,
        this.liveDeltaSubscriberCount - 1,
      );
    };
  }

  hasViewers(): boolean {
    return this.viewerLifecycle.hasViewers();
  }

  registerViewer(): () => void {
    return this.viewerLifecycle.registerViewer();
  }

  /** True when reload can detach without losing YA-owned queued input. */
  canDetachForServerReload(): boolean {
    return (
      this.teardown.canDetach &&
      this.queueDepth === 0 &&
      !this.hasVolatileDeferredMessages()
    );
  }

  /**
   * Terminate the process with a reason (e.g., staleness detection), and stop
   * the underlying CLI process so none is orphaned.
   */
  terminate(reason: string): void {
    this.teardown.terminate(reason);
  }

  /**
   * Mark this process terminated, then wait until its provider runtime is
   * verified gone. Replacement ownership must not begin before this resolves.
   */
  terminateAndWait(reason: string): Promise<ProcessAbortResult> {
    return this.teardown.terminateAndWait(reason);
  }

  /** Stop the provider; resolves only once it is verified stopped. */
  abort(): Promise<ProcessAbortResult> {
    return this.teardown.abort();
  }

  /**
   * End this server generation's provider client without requiring the
   * provider runtime itself to exit. Used only for reload-safe runtimes whose
   * next owner is the replacement server generation.
   */
  detachForServerReload(): Promise<void> {
    return this.teardown.detachForServerReload();
  }

  /**
   * Hand the session's current client views to the provider owner. A failed
   * hand-off leaves the agent the previous views until the next publication.
   */
  publishAgentSessionViews(
    views: Parameters<AgentSessionPublisher["publishViews"]>[0],
  ): void {
    this.agentPublisher.publishViews(views);
  }

  configureIdleReap(
    apiTimeout: number | "cache" | undefined,
    deadline: (since: number) => number | undefined,
    serverTimeoutMs?: number,
  ): void {
    this.viewerLifecycle.configureIdleReap(
      typeof apiTimeout === "number" ? apiTimeout * 1000 : undefined,
      deadline,
      serverTimeoutMs,
    );
  }

  updateIdleTimeoutMs(idleTimeoutMs: number): void {
    this.viewerLifecycle.updateIdleTimeoutMs(idleTimeoutMs);
  }
}
