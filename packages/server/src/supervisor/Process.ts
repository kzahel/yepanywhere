import { parseProviderSteeringState } from "@yep-anywhere/shared";
import {
  isProviderToolResult,
  observeProviderUserTurn,
} from "./non-human-user-turn.js";
import type { InputPlacement } from "./input-order.js";
import { isInputTakenNotice, takenInputIds } from "../sdk/input-taken.js";
import {
  extractMessageText,
  isClaudeSdkApiErrorMessage,
} from "./provider-runtime-status.js";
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
import {
  NativeSessionBinding,
  NativeSessionBindingError,
} from "./native-session-binding.js";
import { PatientQueuePersistence } from "./patient-queue-persistence.js";
import { observeProviderInputIds } from "../sdk/providers/creation-runtime-identity.js";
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
import {
  isClaudeProviderName,
  isLocalCommandEchoTurn,
} from "@yep-anywhere/shared";
import { DEFAULT_IDLE_TIMEOUT_MS } from "../defaults.js";
import { getLogger } from "../logging/logger.js";
import type { ToolResultMediaMessageMaterializer } from "../media/ToolResultMediaMessageMaterializer.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import {
  getProjectName,
  type ProjectDisplayNameResolver,
} from "../projects/paths.js";
import type { AgentMessageQueue } from "../sdk/messageQueue.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import { withMessageTimestamp } from "./message-timestamp.js";
import {
  PROCESS_ABORT_TIMEOUT_MS,
  waitForLocalPidExit,
  waitUntilAbortDeadline,
} from "./provider-abort-verification.js";
import {
  describeClaudeSdkApiError,
  isProcessTerminationError,
  providerFailureNotice,
} from "./provider-failure-classification.js";
import {
  type ClaudeSessionState,
  getClaudeSessionStateChange,
  shouldEmitMessage,
} from "./provider-message-classification.js";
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
  AgentActivity,
  InputRequest,
  ProcessAbortResult,
  ProcessInfo,
  ProcessOptions,
  ProcessState,
} from "./types.js";
export const NATIVE_RECAP_FALLBACK_GRACE_MS = 2_000;

export interface RecapRequestResult {
  supported: boolean;
  emitted: boolean;
  reason?: string;
  /** The recap text, when one was emitted or a native recap won. */
  text?: string;
  /** YA-owned message row to persist as a viewer-only overlay. */
  syntheticMessage?: DurableRecapMessage;
}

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
    ProcessInputOptions {
  /** Opt-in permanent YA identity. Retained callers keep their remap contract. */
  managedIdentity?: ManagedProcessIdentity;
  /** Provider-owned message queue, shared by real and scripted providers. */
  queue: AgentMessageQueue;
  /** Abort function from real SDK */
  abortFn?: () => void | Promise<void>;
  /** Release a reload-safe proxy without terminating its provider session. */
  detachForServerReloadFn?: () => void | Promise<void>;
  /**
   * Canonical session id the provider reported in an earlier server
   * generation. A reattached reload-safe runtime never replays that init
   * message, so provider identity settles at construction instead.
   */
  initializedSessionId?: string;
  initialSteering?: import("@yep-anywhere/shared").ProviderSteeringState;
  /** Check if underlying CLI process is still alive (for stale detection) */
  isProcessAlive?: () => boolean;
  /** Return true when an idle process should stay owned for an explicit feature. */
  shouldRetainIdleProcess?: (sessionId: string) => boolean;
  /** Names the project in `getInfo()`; defaults to the path's name. */
  projectDisplayName?: ProjectDisplayNameResolver;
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
  /** Durable YA automation pause owned by session metadata. */
  isAutomationPaused?: () => boolean;
  /** Replace the per-client views the optional owning-session projection serves. */
  publishAgentSessionViewsFn?: (
    views: readonly import("@yep-anywhere/shared").SessionClientView[],
  ) => void | Promise<void>;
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
  /**
   * Publish the provider's real session id to environment bridges that affect
   * future tool shells spawned by the provider child process.
   */
  publishAgentctlSessionIdFn?: (sessionId: string) => void | Promise<void>;
  /** How this process should request native prompt suggestions. */
  promptSuggestionMode?: PromptSuggestionMode;
  /** Durable store for long-lived patient queued messages. */
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  /** Materializes image-bearing tool results before replay or emission. */
  toolResultMediaStore?: ToolResultMediaStore;
}

export class Process {
  private steering:
    | import("@yep-anywhere/shared").ProviderSteeringState
    | undefined;
  readonly id: string;
  private readonly _sessionId: string;
  readonly projectPath: string;
  readonly projectId: UrlProjectId;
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
  private unsubscribeMessageQueueYielded: (() => void) | undefined;
  private toolResultMediaMaterializer:
    | ToolResultMediaMessageMaterializer
    | undefined;
  private abortFn: (() => void | Promise<void>) | null;
  private detachForServerReloadFn: (() => void | Promise<void>) | null;
  private liveDeltaSubscriberCount = 0;
  readonly viewerLifecycle: ProcessViewerLifecycle;

  readonly promptSuggestionMode: PromptSuggestionMode;
  private publishAgentSessionViewsFn: ProcessConstructorOptions["publishAgentSessionViewsFn"];

  private interruptFn: ProcessConstructorOptions["interruptFn"];
  private appendConversationContextFn: ProcessConstructorOptions["appendConversationContextFn"];
  private readonly mcpAppRequestFn: ProcessConstructorOptions["mcpAppRequestFn"];

  /** Function to get supported models (SDK 0.2.7+) */
  private supportedModelsFn: (() => Promise<ModelInfo[]>) | null;

  private getContextBreakdownFn: (() => Promise<ContextBreakdown>) | null;
  /** Function to dispatch a provider-native slash command out-of-band. */
  private runProviderCommandFn:
    | ((command: string, argument?: string) => Promise<ProviderCommandResult>)
    | null;
  private publishAgentctlSessionIdFn:
    | ((sessionId: string) => void | Promise<void>)
    | null;
  private readonly providerStartsOnFirstMessage: boolean;
  private readonly managedIdentity: ManagedProcessIdentity | undefined;

  /** Check if underlying CLI process is still alive (undefined = not available). */
  private _isProcessAlive: (() => boolean) | null;

  /** OS PID of the spawned agent child process (supports deferred resolution) */
  private _pidResolver: number | (() => number | undefined) | undefined;
  private _lastKnownPid: number | undefined;
  /** Monotonic marker for assistant output observed by this process. */
  private _assistantActivityVersion = 0;
  /** Monotonic marker for delivery intent received before any async priming. */
  private _inputIntentVersion = 0;

  private _compactAtContextPercent: number | undefined;
  private _compactAtContextWindow: number | undefined;
  private _forceYaOrchestratedCompaction: boolean;
  readonly compactAtContextTokenLimit: number | undefined;
  readonly launchCompactPercentOverride: number | undefined;
  /** Configured model endpoint the provider bound this session to at launch. */
  readonly gatewayServiceId: string | undefined;

  /** Promise that resolves when the process fully terminates (CLI exits) */
  private _exitPromise: Promise<void>;
  private _exitResolve: (() => void) | null = null;
  private abortInFlight: Promise<ProcessAbortResult> | null = null;
  /** Registry release is one event, regardless of which terminal path finishes. */
  private completionEmitted = false;

  private readonly sdkIterator: AsyncIterator<SDKMessage>;

  constructor(
    sdkIterator: AsyncIterator<SDKMessage>,
    options: ProcessConstructorOptions,
  ) {
    this.sdkIterator = coalesceStreamingSnapshots(sdkIterator);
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
    this.projectId = options.projectId;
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
          if (state.type === "idle") this.messageQueue.onConsumerIdle?.();
        },
      },
    );

    this.messageQueue = options.queue;
    this.steering = options.initialSteering;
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
      NATIVE_RECAP_FALLBACK_GRACE_MS,
      options,
    );
    this.abortFn = options.abortFn ?? null;
    this.detachForServerReloadFn = options.detachForServerReloadFn ?? null;
    this.provider = options.provider;
    this.toolResultMediaMaterializer =
      options.toolResultMediaStore?.createMaterializer(
        {
          provider: this.provider,
          projectId: this.projectId,
          projectPath: this.projectPath,
          getSessionId: () => this._sessionId,
        },
        { live: true },
      );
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
    this.publishAgentSessionViewsFn = options.publishAgentSessionViewsFn;
    this.interruptFn = options.interruptFn;
    this.appendConversationContextFn = options.appendConversationContextFn;
    this.mcpAppRequestFn = options.mcpAppRequestFn;
    this.supportedModelsFn = options.supportedModelsFn ?? null;
    this.getContextBreakdownFn = options.getContextBreakdownFn ?? null;
    this._pidResolver = options.pid;
    this.runProviderCommandFn = options.runProviderCommandFn ?? null;
    this.providerStartsOnFirstMessage =
      options.providerInitializesOnFirstMessage === true;
    this.publishAgentctlSessionIdFn =
      options.publishAgentctlSessionIdFn ?? null;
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
      isAutomationPaused,
      onRetentionChanged: () => this.viewerLifecycle.retentionChanged(),
    });
    this.runtimeStatus = new ProviderRuntimeStatusTracker(
      this.provider,
      this.lifecycle,
      options.initialProviderRuntimeStatus ?? null,
    );
    this.promptSuggestionMode = options.promptSuggestionMode ?? "off";

    // Exit promise resolves when the CLI process fully terminates
    this._exitPromise = new Promise((resolve) => {
      this._exitResolve = resolve;
    });
    this.nativeBinding = new NativeSessionBinding(
      this.managedIdentity,
      options.initializedSessionId,
    );

    const viewerLifecycleOptions: ProcessViewerLifecycleOptions = {
      processId: this.id,
      projectId: this.projectId,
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
      isPreparingInput: () => isPreparingInput(this),
      onIdleReap: () => this.handleIdleReap(),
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
        finishTransitionToIdle: () => this.finishTransitionToIdle(),
        continueAfterTurnBoundary: (refresh) =>
          this.continueAfterTurnBoundary(refresh),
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
        releaseHeldTurnBoundary: () => this.releaseHeldTurnBoundary(),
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
      lastSeenAssistantHead: () => this.recaps.lastSeenAssistantHead(),
      transitionToIdle: () => this.transitionToIdle(),
      continueAfterTurnBoundary: () => this.continueAfterTurnBoundary(),
    });

    this.unsubscribeMessageQueueYielded = this.messageQueue.subscribeYielded?.(
      (messages) => {
        this.delivery.settleTakenInput(messages);
        this.deferred.compaction.observeTakenInput(messages);
        this.delivery.publishTakenTurn(messages);
      },
    );

    // Start processing messages from the SDK
    void this.processMessages();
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
    return this._assistantActivityVersion;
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
    return !!this.interruptFn;
  }

  /** Stop this turn while retaining the provider session. */
  async interrupt(options?: {
    source?: string;
    extraMessages?: UserMessage[];
    preamble?: string;
    beforeQueueDrain?: () => Promise<void>;
  }): Promise<boolean> {
    if (!this.interruptFn) {
      return false;
    }

    const log = getLogger();
    log.info(
      {
        event: "process_interrupt",
        sessionId: this._sessionId,
        processId: this.id,
        projectId: this.projectId,
        currentState: this.lifecycle.state.type,
      },
      `Interrupting process: ${this._sessionId}`,
    );

    if (this.queuedCompactionBlocksInput) return false;
    const interrupted = await this.interruptFn(options?.source);

    if (interrupted !== false) {
      await options?.beforeQueueDrain?.();
      this.approvals.resolvePendingToolApprovals("Operation interrupted");
      if (this.lifecycle.state.type === "waiting-input") {
        this.lifecycle.transitionToInTurnForWake("tool-approval-resolved");
      }
    }

    // After interrupt, drain all queued messages (direct + deferred) and deliver
    // as a single concatenated batch with the interrupt preamble so the agent
    // knows to treat prior work as resumable.
    if (interrupted !== false) {
      this.delivery.forgetInputBehindNote();
      const directDrained = this.messageQueue.drainAsync
        ? await this.messageQueue.drainAsync()
        : this.messageQueue.drain();
      this.delivery.steerHandoff.dequeued(directDrained);
      const deferredDrained = this.deferred.drainForInterrupt();

      const all = [
        ...directDrained,
        ...deferredDrained,
        ...(options?.extraMessages ?? []),
      ];
      if (all.length > 0) {
        // Effort overrides own a whole turn, including after an interrupt.
        // Retain order without merging their text into another turn's effort.
        if (
          all.some(
            (message) => message.metadata?.turnEffort || message.queuedCompact,
          )
        ) {
          for (const [index, message] of all.entries()) {
            this.deferMessage(
              index === 0 && !message.queuedCompact
                ? this.delivery.concatMessages([message], {
                    interrupted: true,
                    preamble: options?.preamble,
                  })
                : message,
              { promoteIfReady: false },
            );
          }
          if (this.lifecycle.state.type === "idle")
            this.deferred.promoteEligibleDeferredAfterTurn();
          this.releaseHeldTurnBoundary();
          return true;
        }
        const combined = this.delivery.concatMessages(all, {
          interrupted: true,
          preamble: options?.preamble,
        });
        this.queueMessage(combined, { allowSteer: false });
      }
      this.releaseHeldTurnBoundary();
    }

    return interrupted !== false;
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

  private emitCompletion(): void {
    if (this.completionEmitted) return;
    this.completionEmitted = true;
    this.unsubscribeMessageQueueYielded?.();
    this.unsubscribeMessageQueueYielded = undefined;
    this.delivery.settleHeldNoteUnread();
    this.lifecycle.emit({ type: "complete" });
  }

  /**
   * An unrequested provider death during a turn tears that turn down, and
   * some providers (Codex) then persist it as an ordinary interrupt. Publish
   * a notice row so the transcript attributes the stop; Supervisor persists it
   * with the session's local-command rows from the terminated event. A death
   * between turns interrupted nothing, so its caller publishes no notice.
   */
  private publishProviderFailureNotice(
    error: Error,
  ): Promise<DurableLocalCommandMessage> {
    return this.transcript.publishLocalNotice(providerFailureNotice(error));
  }

  /**
   * Mark the process as terminated due to an error or external termination.
   * Emits a terminated event and cleans up resources.
   */
  private markTerminated(
    reason: string,
    error?: Error,
    options?: { failureNotice?: DurableLocalCommandMessage },
  ): void {
    if (this.lifecycle.state.type === "terminated") {
      return; // Already terminated
    }

    this.nativeBinding.reject(
      error ??
        new Error(
          `Process terminated before reporting a provider session id: ${reason}`,
        ),
    );

    const log = getLogger();
    const durationMs = Date.now() - this.startedAt.getTime();
    const pendingApprovalCount = this.approvals.pendingCount;

    log.warn(
      {
        event: "process_terminated",
        sessionId: this._sessionId,
        processId: this.id,
        projectId: this.projectId,
        reason,
        errorMessage: error?.message,
        errorStack: error?.stack,
        durationMs,
        pendingApprovalCount,
        previousState: this.lifecycle.state.type,
      },
      `Process terminated: ${this._sessionId} - ${reason}`,
    );

    this.viewerLifecycle.stop();
    this.keepalive.clearTimer();
    this.transcript.replay.stop();
    this.admission.streamEnded = true;
    this.runtimeStatus.clearRetrying();

    this.approvals.resolvePendingToolApprovals(`Process terminated: ${reason}`);

    this.lifecycle.setState({ type: "terminated", reason, error });
    this.delivery.settleHeldNoteUnread();
    this.deferred.compaction.fail(
      "Provider ended before queued compaction completed",
    );
    this.deferred.compaction.release();
    this.lifecycle.emit({
      type: "terminated",
      reason,
      error,
      ...(options?.failureNotice
        ? { failureNotice: options.failureNotice }
        : {}),
    });
    if (this.viewerLifecycle.hasUnverifiedProviderOwnership) return;

    this.emitCompletion();

    // Resolve exit promise so abort() callers can wait for full termination
    if (this._exitResolve) {
      this._exitResolve();
      this._exitResolve = null;
    }
  }

  private retainLifecycleTeardownFailure(reason: string, error: unknown): void {
    if (this.completionEmitted) return;
    const failure = error instanceof Error ? error : new Error(String(error));
    getLogger().error(
      {
        event: "lifecycle_teardown_failed",
        sessionId: this._sessionId,
        processId: this.id,
        projectId: this.projectId,
        reason,
        errorMessage: failure.message,
        errorStack: failure.stack,
      },
      `Provider teardown remains unverified: ${this._sessionId}`,
    );
    this.lifecycle.setState({ type: "terminated", reason, error: failure });
    this.lifecycle.emit({ type: "terminated", reason, error: failure });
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
    let activity: AgentActivity;
    if (this.lifecycle.state.type === "terminated") {
      activity = "terminated";
    } else if (this.lifecycle.state.type === "waiting-input") {
      activity = "waiting-input";
    } else if (this.lifecycle.state.type === "idle") {
      // Idle but with provider-retained background work counts as active.
      activity = this.isRetainingProviderWork() ? "in-turn" : "idle";
    } else {
      activity = "in-turn";
    }

    const info: ProcessInfo = {
      steering: this.steering,
      id: this.id,
      sessionId: this._sessionId,
      projectId: this.projectId,
      projectPath: this.projectPath,
      projectName: this.projectDisplayName(this.projectPath),
      sessionTitle: null, // Will be populated by Supervisor with session data
      state: activity,
      startedAt: this.startedAt.toISOString(),
      queueDepth: this.queueDepth,
      provider: this.provider,
      model: this.resolvedModel,
      // The requested YA launch alias (e.g. "opus"), distinct from the reported
      // model above. Keys per-model settings; the route enrichment fills the
      // persisted/helper fallback when this is absent (non-YA-started sessions).
      requestedModel: this.requestedModel,
      ...(this.gatewayServiceId
        ? { gatewayServiceId: this.gatewayServiceId }
        : {}),
      serviceTier: this.serviceTier,
      thinking: this.thinking,
      effort: this.effort,
      pid: this.pid,
      liveness: this.getLivenessSnapshot(),
      providerRuntimeStatus: this.runtimeStatus.current,
      recapMode: this.recapMode,
      recapAfterSeconds: this.recapAfterSeconds,
      promptSuggestionMode: this.promptSuggestionMode,
      helperSideModel: this.helperSideModel,
      sandboxEnforcement: this.sandboxEnforcement,
    };

    // Add idleSince if idle
    if (this.lifecycle.state.type === "idle") {
      info.idleSince = this.lifecycle.state.since.toISOString();
    }

    return info;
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
   * has not consumed yet.
   */
  cancelUnconfirmedSteerMessage(tempId: string): boolean {
    return this.delivery.cancelUnconfirmedSteerMessage(tempId);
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

  /** Steer a patient entry, and every one ahead of it, in now. */
  steerPatientDeferredMessagesThrough(
    tempId: string,
  ): ReturnType<ProcessDeferredQueue["steerPatientDeferredMessagesThrough"]> {
    return this.deferred.steerPatientDeferredMessagesThrough(tempId);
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
      this.detachForServerReloadFn !== null &&
      this.queueDepth === 0 &&
      !this.hasVolatileDeferredMessages()
    );
  }

  /**
   * Terminate the process with a reason (e.g., staleness detection).
   * Unlike abort(), this records the reason for logging/debugging.
   * Also calls abortFn to kill the underlying CLI process, preventing
   * orphaned processes that continue running after Yep stops tracking them.
   */
  terminate(reason: string): void {
    if (this.managedIdentity) {
      void this.terminateAndWait(reason).catch(() => undefined);
      return;
    }
    if (!this.viewerLifecycle.hasUnverifiedProviderOwnership) {
      // Kill the underlying CLI process first (if available), so it doesn't
      // continue running as an orphan after we unregister from the Supervisor.
      this.requestProviderAbortWithoutWaiting(reason);
    }
    this.markTerminated(reason);
  }

  /**
   * Mark this process terminated, then wait until its provider runtime is
   * verified gone. Replacement ownership must not begin before this resolves.
   */
  async terminateAndWait(reason: string): Promise<ProcessAbortResult> {
    this.viewerLifecycle.beginTeardownVerification();
    this.markTerminated(reason);
    try {
      return await this.abort();
    } catch (error) {
      this.retainLifecycleTeardownFailure(
        `${reason} provider teardown failed`,
        error,
      );
      throw error;
    }
  }

  private async requestProviderAbort(): Promise<void> {
    await this.abortFn?.();
  }

  private requestProviderAbortWithoutWaiting(reason: string): void {
    void this.requestProviderAbort().catch((error) => {
      getLogger().error(
        {
          event: "provider_abort_failed",
          sessionId: this._sessionId,
          processId: this.id,
          projectId: this.projectId,
          reason,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        `Provider abort failed: ${this._sessionId}`,
      );
    });
  }

  async abort(): Promise<ProcessAbortResult> {
    if (this.managedIdentity) {
      this.admission.transportFailed = true;
      this.viewerLifecycle.beginTeardownVerification();
    }
    const activeAbort = this.abortInFlight;
    if (activeAbort !== null) return activeAbort;

    const attempt = this.abortAndVerify();
    this.abortInFlight = attempt;
    try {
      return await attempt;
    } catch (error) {
      if (this.managedIdentity && !this.isTerminated) {
        this.retainLifecycleTeardownFailure(
          "managed provider abort teardown failed",
          error,
        );
      }
      throw error;
    } finally {
      if (this.abortInFlight === attempt) {
        this.abortInFlight = null;
      }
    }
  }

  private async abortAndVerify(): Promise<ProcessAbortResult> {
    this.viewerLifecycle.stop();
    this.keepalive.clearTimer();
    this.transcript.replay.stop();
    this.runtimeStatus.clearRetrying();
    const pid = this.pid;
    const deadline = Date.now() + PROCESS_ABORT_TIMEOUT_MS;
    const providerAbortOutcome = this.requestProviderAbort().then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    let verification: ProcessAbortResult["verification"] | undefined;
    if (pid !== undefined) {
      const remainingMs = Math.max(0, deadline - Date.now());
      if (!(await waitForLocalPidExit(pid, remainingMs))) {
        throw new Error(`Provider PID ${pid} is still running after abort`);
      }
      // A provider may own descendants in the same process group after its
      // leader exits. When it exposes stronger liveness, let its shutdown
      // promise finish and require that group-level check to agree.
      // Only then does the group's own TERM/KILL ladder start, so it gets the
      // whole budget again.
      if (this._isProcessAlive?.()) {
        const abortOutcome = await waitUntilAbortDeadline(
          providerAbortOutcome,
          Date.now() + PROCESS_ABORT_TIMEOUT_MS,
          `Timed out waiting for provider process group ${pid} to stop`,
        );
        if (!abortOutcome.ok) throw abortOutcome.error;
        if (this._isProcessAlive?.() !== false) {
          throw new Error(
            `Provider process group for PID ${pid} is still running after abort`,
          );
        }
      }
      verification = "pid";
    } else {
      const abortOutcome = await waitUntilAbortDeadline(
        providerAbortOutcome,
        deadline,
        "Timed out waiting for provider shutdown",
      );
      if (!abortOutcome.ok) throw abortOutcome.error;
    }

    if (verification === undefined && this._isProcessAlive) {
      if (this.isProcessAlive !== false) {
        throw new Error(
          "Provider still reports its process as running after abort",
        );
      }
      verification = "provider";
    } else if (verification === undefined) {
      await waitUntilAbortDeadline(
        this._exitPromise,
        deadline,
        "Timed out waiting for provider iterator to stop",
      );
      verification = "iterator";
    }

    this.viewerLifecycle.completeTeardownVerification();
    this.emitCompletion();
    this.lifecycle.clearListeners();

    return {
      processId: this.id,
      sessionId: this._sessionId,
      ...(pid !== undefined ? { pid } : {}),
      verifiedStopped: true,
      verification,
    };
  }

  /**
   * End this server generation's provider client without requiring the
   * provider runtime itself to exit. Used only for reload-safe runtimes whose
   * next owner is the replacement server generation.
   */
  async detachForServerReload(): Promise<void> {
    // Set this before the first await. The shutdown caller checks volatile
    // queue blockers immediately before entering here, so no client turn can
    // slip into YA-owned memory after that decision.
    const viewerPresencePublication =
      this.viewerLifecycle.prepareForServerReload();
    this.keepalive.clearTimer();
    this.transcript.replay.stop();
    this.runtimeStatus.clearRetrying();
    await viewerPresencePublication;
    const deadline = Date.now() + PROCESS_ABORT_TIMEOUT_MS;
    await waitUntilAbortDeadline(
      this.detachForServerReloadFn
        ? Promise.resolve(this.detachForServerReloadFn())
        : this.requestProviderAbort(),
      deadline,
      "Timed out detaching provider client for server reload",
    );
    await waitUntilAbortDeadline(
      this._exitPromise,
      deadline,
      "Timed out waiting for provider iterator to detach",
    );
    if (this.lifecycle.state.type !== "terminated") {
      this.emitCompletion();
    }
    this.lifecycle.clearListeners();
  }

  private async processMessages(): Promise<void> {
    try {
      while (!this.admission.streamEnded) {
        const result = await this.sdkIterator.next();
        if (this.admission.streamEnded) break;

        if (result.done) {
          this.admission.streamEnded = true;
          if (!this.nativeBinding.settled) {
            this.nativeBinding.reject(
              new Error(
                "Provider session completed before reporting a session id",
              ),
            );
          }
          // Reload ends this controller's iterator, not the hosted worker.
          // Its replacement owns the surviving provider and callbacks.
          if (
            this.detachForServerReloadFn &&
            this.viewerLifecycle.isDetachingForServerReload
          )
            break;
          if (this.managedIdentity) {
            if (this.abortInFlight || this.completionEmitted) break;
            // Verify without awaiting this loop or promoting deferred input.
            void this.terminateAndWait("provider stream completed").catch(
              () => undefined,
            );
          } else if (this.lifecycle.state.type !== "waiting-input") {
            void this.transitionToIdle({ applyPendingEffort: false });
          }
          break;
        }

        let message = withMessageTimestamp(result.value);
        if (
          this.managedIdentity &&
          isClaudeSdkApiErrorMessage(this.provider, message)
        ) {
          // Fatal native frames still publish their useful failure text. Close
          // both admissions before status/message listeners or materialization.
          this.admission.transportFailed = true;
          this.viewerLifecycle.beginTeardownVerification();
        }

        if (
          message.session_id &&
          (!this.nativeBinding.id ||
            (message.type === "system" && message.subtype === "init"))
        ) {
          this.nativeBinding.bind(message.session_id);
        }
        if (message.session_id) {
          if (message.session_id !== this.nativeBinding.id) {
            throw new NativeSessionBindingError(
              "Provider output does not match its native binding",
            );
          }
          message = { ...message, session_id: this._sessionId };
        }
        if (
          this.managedIdentity &&
          message.type === "user" &&
          message.uuid &&
          !this.nativeBinding.id
        ) {
          throw new Error("Provider input arrived before native binding");
        }
        if (this.managedIdentity && this.nativeBinding.id) {
          observeProviderInputIds(
            message,
            isClaudeProviderName(this.provider),
            (id) => this.managedIdentity!.observeProviderInput(id),
          );
        }

        if (this.toolResultMediaMaterializer) {
          message =
            await this.toolResultMediaMaterializer.materializeMessage(message);
        }
        // A receipt reserves its visible position before awaiting disk. Let it
        // publish before provider output that arrived during that save.
        while (this.transcript.localNoticePublication !== null) {
          await this.transcript.localNoticePublication;
        }
        this.transcript.publishInputPlacement(
          this.transcript.inputOrder.taken(
            takenInputIds(message),
            this.transcript.replay.cursor,
          ),
        );
        // YA's own notice says nothing about provider activity.
        if (isInputTakenNotice(message)) continue;
        const receivedAt = new Date();
        if (
          message.type === "system" &&
          message.subtype === "init" &&
          message.steering
        )
          this.steering = parseProviderSteeringState(message.steering);
        this.livenessTracker.noteProviderMessage(message, receivedAt);
        this.recaps.recordNativeRecap(message, receivedAt);
        this.runtimeStatus.observe(message, receivedAt);
        if (Array.isArray(message.slash_command_inventory)) {
          const inventory = message.slash_command_inventory as SlashCommand[];
          await this.commands.reportInventory(inventory);
          this.commands.adopt(inventory);
        }

        // Buffer non-stream_event messages for replay; retire steer echoes once emitted.
        const isProviderUserTurn =
          message.type === "user" && !isProviderToolResult(message);
        const userTurnObservation = isProviderUserTurn
          ? observeProviderUserTurn(
              message,
              [this.transcript.replay.messages()],
              this.transcript.inputOrder.steerEchoes,
            )
          : undefined;
        if (userTurnObservation?.resolvedTurnId) {
          this.lifecycle.emit({
            type: "non-human-user-turn-id-resolved",
            ...userTurnObservation.resolvedTurnId,
          });
        }
        const isDuplicateUserEcho =
          userTurnObservation?.isDuplicateUserEcho ?? false;
        if (
          shouldEmitMessage(message) &&
          message.type !== "stream_event" &&
          !isDuplicateUserEcho
        )
          this.transcript.replay.append(message);

        // Capture completed assistant text for recaps (topics/recaps.md),
        // excluding local slash-command output from recaps and activity counts.
        if (message.type === "assistant" && !isLocalCommandEchoTurn(message)) {
          this._assistantActivityVersion += 1;
          const text = extractMessageText(message);
          if (text) {
            this.recaps.pushRecentAssistantText(text, receivedAt.getTime());
          }
        }

        // Extract session ID from init message
        if (
          message.type === "system" &&
          message.subtype === "init" &&
          message.session_id
        ) {
          const log = getLogger();
          this.nativeBinding.report(this.nativeBinding.id ?? this._sessionId);

          log.info(
            {
              event: "session_id_received",
              sessionId: this._sessionId,
              nativeSessionId: this.nativeBinding.id,
              processId: this.id,
              projectId: this.projectId,
            },
            `Session ID received from SDK: ${this._sessionId}`,
          );

          this.publishAgentctlSessionId(this._sessionId);
        }

        if (!this.effortControl.configurationHold.active)
          this.models.observeReplyModel(message);

        this.deferred.compaction.observe(message);
        this.lifecycle.promoteIdleForProviderWork(message, receivedAt);

        // See shouldEmitMessage() for why we never filter provider-stream
        // messages by content. Skip only a same-uuid user re-yield: sending
        // that copy again lets the client replace the optimistic echo and
        // drop tempId, after which Grok's differently-id'd jsonl user row
        // cannot confirm it and both bubbles stay.
        if (shouldEmitMessage(message) && !isDuplicateUserEcho) {
          this.lifecycle.emit({ type: "message", message });
        }

        if (isClaudeSdkApiErrorMessage(this.provider, message)) {
          if (!this.managedIdentity) {
            this.requestProviderAbortWithoutWaiting(
              "Claude SDK API error; restart required",
            );
          }
          this.markTerminated(
            "Claude SDK API error; restart required",
            new Error(describeClaudeSdkApiError(message)),
          );
          if (this.managedIdentity) {
            void this.terminateAndWait(
              "Claude SDK API error; restart required",
            ).catch(() => undefined);
          }
          return;
        }

        const claudeSessionState = getClaudeSessionStateChange(message);
        if (claudeSessionState) {
          const effortUpdate =
            this.handleClaudeSessionStateChanged(claudeSessionState);
          if (effortUpdate !== undefined) {
            await effortUpdate;
          }
        } else if (
          message.type === "system" &&
          message.subtype === "input_request"
        ) {
          // Legacy mock SDK behavior - handle input_request message
          this.approvals.handleInputRequest(message);
        } else if (message.type === "result") {
          this.models.observeModelUsage(message);
          const effortUpdate = this.transitionToIdle();
          if (effortUpdate !== undefined) {
            await effortUpdate;
          }
        }
        // Note: deferred messages are intentionally NOT promoted at completed
        // tool-result boundaries. A queued (`deferred`) item delivers at the
        // end of the whole turn (transitionToIdle), matching native Codex app
        // queue semantics; injecting into the live turn is the explicit
        // `steer` action only. See
        // topics/message-control-steer-queue-btw-later-interrupt.md.
      }
    } catch (error) {
      const err = error as Error;
      this.nativeBinding.reject(err);
      if (
        this.detachForServerReloadFn &&
        this.viewerLifecycle.isDetachingForServerReload
      )
        return;

      if (
        this.viewerLifecycle.hasUnverifiedProviderOwnership &&
        isProcessTerminationError(err)
      ) {
        return;
      }

      const log = getLogger();

      log.error(
        {
          event: "process_error",
          sessionId: this._sessionId,
          processId: this.id,
          projectId: this.projectId,
          errorMessage: err.message,
          errorStack: err.stack,
          currentState: this.lifecycle.state.type,
        },
        `Process error: ${this._sessionId} - ${err.message}`,
      );

      // Listeners run synchronously and may submit input from the error event.
      // Close admission before publishing it or awaiting the failure notice.
      const verifyOwnership =
        Boolean(this.managedIdentity) ||
        err instanceof NativeSessionBindingError;
      const providerTerminated =
        verifyOwnership || isProcessTerminationError(err);
      if (providerTerminated) this.admission.transportFailed = true;
      if (verifyOwnership) {
        // Close replacement ownership before synchronous error listeners run.
        this.viewerLifecycle.beginTeardownVerification();
      }
      this.runtimeStatus.clearRetrying();
      this.lifecycle.emit({ type: "error", error: err });

      if (providerTerminated) {
        const turnWasRunning =
          this.lifecycle.state.type === "in-turn" ||
          this.lifecycle.state.type === "waiting-input";
        const failureNotice =
          turnWasRunning && !this.abortInFlight
            ? await this.publishProviderFailureNotice(err)
            : undefined;
        this.markTerminated("underlying process terminated", err, {
          failureNotice,
        });
        if (verifyOwnership) {
          // terminateAndWait retains/logs failed verification. Do not await here:
          // no-liveness adapters verify this same iterator's exit promise.
          void this.terminateAndWait(
            "provider identity or managed stream failed",
          ).catch(() => undefined);
        }
        return;
      }

      // The loop has left the iterator, so no queued steer can run.
      this.admission.streamEnded = true;
      // Don't transition to idle if we're waiting for input
      if (
        this.lifecycle.state.type !== "waiting-input" &&
        !this.effortControl.effortBoundaryBlocked
      ) {
        const effortUpdate = this.transitionToIdle();
        if (effortUpdate !== undefined) {
          await effortUpdate;
        }
      }
    } finally {
      this.deferred.compaction.fail(
        "Provider stream ended before compaction was confirmed",
      );
      this.deferred.compaction.release();
      try {
        this.managedIdentity?.ownerExited?.();
      } catch (error) {
        getLogger().error(
          {
            event: "creation_owner_exit_record_failed",
            sessionId: this._sessionId,
            error,
          },
          "Could not record creation owner exit",
        );
      }
      // Resolve on every iterator exit so teardown can verify this loop without
      // circular waiting. markTerminated may already have resolved it.
      if (this._exitResolve) {
        this._exitResolve();
        this._exitResolve = null;
      }
    }
  }

  private handleClaudeSessionStateChanged(
    state: ClaudeSessionState,
  ): Promise<void> | void {
    switch (state) {
      case "idle":
        if (this.lifecycle.state.type !== "waiting-input") {
          return this.transitionToIdle();
        }
        break;

      case "running":
        this.delivery.steerHandoff.turnStarted();
        if (
          this.lifecycle.state.type === "waiting-input" &&
          this.approvals.pendingCount > 0
        ) {
          this.viewerLifecycle.suspendIdleDeadline();
          return;
        }
        if (this.lifecycle.state.type !== "in-turn") {
          this.lifecycle.transitionToInTurnForWake("session-state-running");
        } else {
          this.viewerLifecycle.suspendIdleDeadline();
        }
        break;

      case "requires_action":
        if (this.lifecycle.state.type === "idle") {
          this.lifecycle.transitionToInTurnForWake(
            "session-state-requires-action",
          );
        } else {
          this.viewerLifecycle.suspendIdleDeadline();
        }
        break;
    }
  }

  private transitionToIdle(options?: {
    applyPendingEffort?: boolean;
  }): Promise<void> | void {
    this.viewerLifecycle.suspendIdleDeadline();
    this.runtimeStatus.clearRetrying();
    if (this.queuedCompactionBlocksInput) {
      this.lifecycle.setState({ type: "idle", since: new Date() });
      return;
    }

    // A provider turn boundary ends the special steering-retention window.
    // Move any aged-out echoes back into the ordinary replay window to cover
    // the short gap before the provider's durable transcript becomes visible.
    this.transcript.releaseActiveSteerEchoes();

    if (
      options?.applyPendingEffort !== false &&
      this.effortControl.hasPendingEffort
    ) {
      return this.effortControl.applyAtTurnBoundary();
    }

    this.effortControl.effortBoundaryBlocked = false;
    this.finishTransitionToIdle();
  }

  /** Ends a turn that waited for a steer which no longer needs one. */
  private releaseHeldTurnBoundary(): void {
    // A reload detaches this process while the provider's turn may go on.
    if (
      this.lifecycle.state.type !== "in-turn" ||
      this.isDetachingForServerReload
    )
      return;
    // From the start of the turn end: settings can change while it is held.
    if (this.delivery.steerHandoff.releaseBoundary())
      void this.transitionToIdle();
  }

  private finishTransitionToIdle(): void {
    if (
      !this.admission.streamEnded &&
      this.delivery.steerHandoff.holdBoundary()
    ) {
      this.lifecycle.transitionToInTurnForWake("user-message");
      return;
    }
    if (this.deferred.yaCommands.size > 0) {
      this.lifecycle.setState({ type: "idle", since: new Date() });
      return;
    }

    this.continueAfterTurnBoundary(true);
  }

  private continueAfterTurnBoundary(refreshIdleState = false): void {
    // Promote deferred messages as the same stitched user turn the provider
    // receives, so the live echo and later transcript catch-up agree.
    if (this.deferred.promoteEligibleDeferredAfterTurn()) {
      this.lifecycle.setState({ type: "in-turn" });
      return;
    }

    if (refreshIdleState || this.lifecycle.state.type !== "idle") {
      this.lifecycle.setState({ type: "idle", since: new Date() });
    }
    this.recaps.flushPendingRecapRequest();
  }

  /**
   * Hand the session's current client views to the provider owner. A failed
   * hand-off leaves the agent the previous views until the next publication.
   */
  publishAgentSessionViews(
    views: readonly import("@yep-anywhere/shared").SessionClientView[],
  ): void {
    if (!this.publishAgentSessionViewsFn) return;
    const fail = (error: unknown) =>
      getLogger().debug(
        {
          event: "agent_session_views_publish_failed",
          sessionId: this._sessionId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Agent session view publication failed",
      );
    try {
      void Promise.resolve(this.publishAgentSessionViewsFn(views)).catch(fail);
    } catch (error) {
      fail(error);
    }
  }

  private publishAgentctlSessionId(sessionId: string): void {
    if (!this.publishAgentctlSessionIdFn) return;

    try {
      const result = this.publishAgentctlSessionIdFn(sessionId);
      if (result && typeof result.then === "function") {
        result.catch((error) => {
          this.logAgentctlSessionIdPublishError(sessionId, error);
        });
      }
    } catch (error) {
      this.logAgentctlSessionIdPublishError(sessionId, error);
    }
  }

  private logAgentctlSessionIdPublishError(
    sessionId: string,
    error: unknown,
  ): void {
    getLogger().warn(
      {
        event: "agentctl_session_id_publish_error",
        sessionId,
        processId: this.id,
        projectId: this.projectId,
        provider: this.provider,
        error: error instanceof Error ? error.message : String(error),
        errorStack: error instanceof Error ? error.stack : undefined,
      },
      "Provider failed to publish AGENTCTL_SESSION_ID",
    );
  }

  updateIdleTimeoutMs(idleTimeoutMs: number): void {
    this.viewerLifecycle.updateIdleTimeoutMs(idleTimeoutMs);
  }

  private handleIdleReap(): void {
    this.admission.streamEnded = true;
    this.lifecycle.emit({ type: "idle-reap" });
    void this.abort().catch((error) => {
      this.retainLifecycleTeardownFailure(
        "idle reap provider teardown failed",
        error,
      );
    });
  }
}
