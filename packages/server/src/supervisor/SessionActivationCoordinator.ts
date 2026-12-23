import {
  DEFAULT_RECAP_AFTER_SECONDS,
  HELPER_SIDE_MODEL_CHEAPEST,
  isYaSessionId,
  type AgentAuthRouterSessionSize,
  type EffortLevel,
  type PermissionRules,
  type PromptSuggestionMode,
  type ProviderName,
  type RecapMode,
  type SessionSandboxLevel,
  type SessionInboxVisibility,
  type ThinkingConfig,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type {
  EffectiveSessionLaunchSettingsValue,
  SessionMetadataService,
} from "../metadata/index.js";
import { getSessionSandboxSettingsError } from "../session-sandbox.js";
import type { RecoveredSessionLaunchSettings } from "../sessions/types.js";
import type { BootInstructions } from "../sessions/session-boot-instructions.js";
import type { AdmissionTier } from "../sdk/providers/provider-memory-budget.mjs";
import { assertProviderExecutable } from "../sdk/providers/retired-provider.js";
import {
  type AgentProvider,
  resolveInheritedForkModel,
} from "../sdk/providers/types.js";
import { codexOSSModelSelection } from "./recap-side-model.js";
import { splitAntigravityLegacyModel } from "../sdk/providers/antigravity-models.js";
import { codexOSSProvider } from "../sdk/providers/codex-oss.js";
import { ClaudeGatewayProvider } from "../sdk/providers/claude-gateway.js";
import type { PermissionMode } from "../sdk/types.js";
import type { Process } from "./Process.js";
import { persistedSandboxFromProcess } from "./sessionSandboxMetadata.js";

/** Launch and live configuration settings for a session. */
export interface ModelSettings {
  /** Trusted tier of this one launch; never submitted, saved or inherited. */
  admissionTier?: AdmissionTier;
  routerId?: string;
  routerAccountId?: string;
  routerPoolId?: string;
  routerPolicy?: string;
  /** Keep claude.ai connectors in a routed Claude session. */
  routerClaudeAiConnectors?: boolean;
  /**
   * Let pool admission choose a Codex account whose included usage is used up
   * by spending its paid credits. Explicit per creation, never inherited.
   */
  routerAllowCredits?: boolean;
  /**
   * Capacity hint for a fresh pool admission. Explicit per creation, never
   * inherited.
   */
  routerSessionSize?: AgentAuthRouterSessionSize;
  /** Explicit installed CLI advertisement for this provider launch. */
  machineControl?: boolean;
  /** Explicit launch opt-in, never inherited by forks or automatic resumes. */
  computerControl?: boolean;
  /** Model to use (e.g., "sonnet", "opus", "haiku"). undefined = use CLI default */
  model?: string;
  /** Exact YA request token, including "default", used for durable restore. */
  requestedModel?: string;
  /** Provider-visible service tier. undefined means provider/default behavior. */
  serviceTier?: string;
  /** Thinking configuration. undefined = thinking disabled for new sessions. */
  thinking?: ThinkingConfig;
  /** Effort level for response quality. undefined = SDK default */
  effort?: EffortLevel;
  /** Optional provider-visible client identity. */
  clientName?: string;
  /** Provider to use for this session. undefined = use default (Claude) */
  providerName?: ProviderName;
  /** SSH host for remote execution (undefined = local) */
  executor?: string;
  /** Environment variables to set on remote. */
  remoteEnv?: Record<string, string>;
  /** Global instructions to append to system prompt. */
  globalInstructions?: string;
  /** Trusted acting user for new launches; resumed sessions retain their owner. */
  instructionUsername?: string;
  /** Permission rules for tool filtering (deny/allow patterns). */
  permissions?: PermissionRules;
  /** How this session should answer away-recap requests. */
  recapMode?: RecapMode;
  /** Browser-away duration before YA asks this process for a recap. */
  recapAfterSeconds?: number;
  /** How this session should request native prompt suggestions. */
  promptSuggestionMode?: PromptSuggestionMode;
  /** Session-level helper side model for simulated helper features. */
  helperSideModel?: string;
  /** Resume strategy. undefined and "full" preserve existing behavior. */
  resumeMode?: "full" | "compact-first";
  /** Resume only through this transcript message UUID. */
  resumeSessionAt?: string;
  /**
   * With `resumeSessionAt`: the prompt UUID of the single turn being
   * dropped, so the provider refuses a truncation that would discard
   * anything else. See topics/session-rewind.md.
   */
  resumeDropsTurn?: string;
  /** Per-model preemptive compaction threshold percentage. */
  compactAtContextPercent?: number;
  /** Effective context window used by the compaction threshold. */
  compactAtContextWindow?: number;
  /** Ignore a provider-native threshold and retain YA orchestration. */
  forceYaOrchestratedCompaction?: boolean;
  /** Claude Code's launch-time auto-compaction percentage override. */
  claudeAutoCompactPercentOverride?: number;
  /** Settled YA host filesystem confinement for this session. */
  sandboxLevel?: SessionSandboxLevel;
  /** Public-only egress boundary; absent means on for project-write. */
  sandboxNetworkFirewall?: boolean;
  /** Opaque project-private provider-state key restored from metadata. */
  sandboxStateKey?: string;
  /** API program creating a new session; a saved value wins at later launches. */
  apiClient?: string;
  labels?: string[];
  inboxVisibility?: SessionInboxVisibility;
  /** A new session's replacement user-level instructions; saved ones win later. */
  bootInstructions?: BootInstructions;
}

export interface SessionReactivationOverrides {
  permissionMode?: PermissionMode;
  modelSettings?: ModelSettings;
}

export interface SessionReactivationOptions {
  preempt?: boolean;
  /** Memory-admission tier; absent means a person is waiting. */
  admissionTier?: AdmissionTier;
  requestedOverrides?: SessionReactivationOverrides;
  /** Reattach only to an already-live hosted runtime; never cold-launch. */
  retainedRuntimeOnly?: boolean;
}

export class SessionConfigurationConflictError extends Error {
  readonly status = 409;
  readonly changes: readonly string[];

  constructor(changes: readonly string[]) {
    super(
      `Cannot apply launch-scoped configuration while the session is active: ${changes.join(", ")}`,
    );
    this.name = "SessionConfigurationConflictError";
    this.changes = changes;
  }
}

/** Joins shutdown before a replacement may claim the same native session. */
export async function restartConfiguredProcess(
  process: Process,
  settings: ModelSettings,
  provider: AgentProvider | null,
  options: {
    requiresRetainedOwner(): boolean;
    hasNativeSource(provider: AgentProvider): Promise<boolean>;
    restartRefused(): Error;
    assertSettings(): void;
    start(provider: AgentProvider): Promise<Process>;
  },
): Promise<Process | null> {
  if (!provider) return null;
  if (
    options.requiresRetainedOwner() &&
    !(
      process.provider === "codex-oss" &&
      provider.name === "codex-oss" &&
      settings.requestedModel !== process.requestedModel &&
      (await options.hasNativeSource(provider))
    )
  )
    throw options.restartRefused();
  options.assertSettings();
  await process.abort();
  return options.start(provider);
}

export function requiresRetainedScopedRuntime(
  sessionId: string,
  metadata: SessionMetadataService | undefined,
  resolveProvider: () => AgentProvider | null,
): boolean {
  if (!isYaSessionId(sessionId) || !metadata?.identities?.resolveYa(sessionId))
    return false;
  const provider = resolveProvider();
  return (
    provider?.runtimeOwner === "host" &&
    provider.supportsNativeResumeSource === true
  );
}

interface ProcessModelConfiguration {
  nextModel: string | undefined;
  nextRequestedModel: string | null;
  nextServiceTier: string | undefined;
  nextThinking: ThinkingConfig | undefined;
  nextEffort: EffortLevel | undefined;
  modelChanged: boolean;
  serviceTierChanged: boolean;
  thinkingChanged: boolean;
  effortChanged: boolean;
  dynamicChange:
    | "model"
    | "model-and-effort"
    | "thinking"
    | "effort"
    | "serviceTier"
    | null;
}

interface PendingProcessLaunchSettings {
  processId: string;
  value: EffectiveSessionLaunchSettingsValue;
}

interface StoppingProcessSettlement {
  processId: string;
  done: Promise<void>;
}

interface SessionCoordinationState {
  activation: Promise<Process> | null;
  configurationTail: Promise<void> | null;
  pendingLaunchSettings: PendingProcessLaunchSettings | null;
  stoppingSettlement: StoppingProcessSettlement | null;
}

export type ReadSessionProvider = (
  sessionId: string,
  projectId: UrlProjectId,
) => Promise<{ provider?: ProviderName } | null>;

export interface SessionActivationCoordinatorOptions {
  defaultPermissionMode: PermissionMode;
  sessionMetadataService?: SessionMetadataService;
  readSessionProvider?: ReadSessionProvider;
  recoverSessionLaunchSettings?: (
    sessionId: string,
    projectId: UrlProjectId,
    provider: ProviderName | undefined,
  ) => Promise<RecoveredSessionLaunchSettings | null | undefined>;
  validateSessionSettings?: (
    sessionId: string,
    model: string | undefined,
    settings: ModelSettings,
  ) => Promise<void>;
  getProcess(processId: string): Process | undefined;
  getProcessForSession(sessionId: string): Process | undefined;
  unregisterProcess(process: Process): void;
  assertProviderOwnershipSettled(process: Process, action: string): void;
  assertSessionSandboxSettings(settings: ModelSettings | undefined): void;
  restartProcess(
    process: Process,
    projectPath: string,
    permissionMode: PermissionMode,
    settings: ModelSettings,
  ): Promise<Process | null>;
  onSuccessfulProviderSession?: (
    sessionId: string,
    provider: ProviderName,
  ) => Promise<void>;
}

export interface ReactivateSessionRequest {
  projectPath: string;
  projectId: UrlProjectId;
  sessionId: string;
  permissionMode?: PermissionMode;
  modelSettings?: ModelSettings;
  requestedOverrides: SessionReactivationOverrides;
  prepareColdActivation(): Promise<void>;
  launchCold(settings: {
    permissionMode: PermissionMode;
    modelSettings: ModelSettings;
  }): Promise<Process>;
}

export function thinkingConfigsEqual(
  current?: ThinkingConfig,
  next?: ThinkingConfig,
): boolean {
  if (current?.type !== next?.type) return false;
  if (!current || !next) return true;
  if (current.type === "adaptive" && next.type === "adaptive") {
    return current.display === next.display;
  }
  if (current.type === "enabled" && next.type === "enabled") {
    return (
      current.budgetTokens === next.budgetTokens &&
      current.display === next.display
    );
  }
  return true;
}

function permissionRulesEqual(
  current: PermissionRules | undefined,
  next: PermissionRules | undefined,
): boolean {
  return JSON.stringify(current) === JSON.stringify(next);
}

function isDynamicThinkingModeConfig(thinking?: ThinkingConfig): boolean {
  return (
    !thinking ||
    thinking.type === "disabled" ||
    (thinking.type === "adaptive" && thinking.display === undefined)
  );
}

export function canApplyThinkingConfigDynamically(
  current?: ThinkingConfig,
  next?: ThinkingConfig,
): boolean {
  if (!isDynamicThinkingModeConfig(current)) return false;
  if (!isDynamicThinkingModeConfig(next)) return false;
  return current?.type !== next?.type;
}

/**
 * Owns the per-session activation and configuration state machine.
 *
 * Every transition is serialized by session id. The caller supplies provider
 * launch/restart operations, while the coordinator returns the single settled
 * Process that owns the session after the transition.
 */
export class SessionActivationCoordinator {
  private readonly sessions = new Map<string, SessionCoordinationState>();

  constructor(private readonly options: SessionActivationCoordinatorOptions) {}

  private stateFor(sessionId: string): SessionCoordinationState {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const created: SessionCoordinationState = {
      activation: null,
      configurationTail: null,
      pendingLaunchSettings: null,
      stoppingSettlement: null,
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  private releaseEmptyState(
    sessionId: string,
    state: SessionCoordinationState,
  ): void {
    if (
      state.activation === null &&
      state.configurationTail === null &&
      state.pendingLaunchSettings === null &&
      state.stoppingSettlement === null &&
      this.sessions.get(sessionId) === state
    ) {
      this.sessions.delete(sessionId);
    }
  }

  hasActivation(sessionId: string): boolean {
    return Boolean(this.sessions.get(sessionId)?.activation);
  }

  async waitForActivation(sessionId: string): Promise<boolean> {
    const activation = this.sessions.get(sessionId)?.activation;
    if (!activation) return false;
    try {
      await activation;
    } catch {
      // The caller retries its ordinary path, which surfaces a fresh failure
      // or recovers after a transient activation failure.
    }
    return true;
  }

  async startActivation<T extends Process>(
    sessionId: string,
    activate: () => Promise<T> | T,
  ): Promise<T> {
    const state = this.stateFor(sessionId);
    const activation = Promise.resolve().then(activate);
    state.activation = activation;
    try {
      return (await activation) as T;
    } finally {
      if (state.activation === activation) {
        state.activation = null;
        this.releaseEmptyState(sessionId, state);
      }
    }
  }

  enqueueConfiguration<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const state = this.stateFor(sessionId);
    const result = (state.configurationTail ?? Promise.resolve())
      .catch(() => undefined)
      .then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    state.configurationTail = tail;
    void tail.finally(() => {
      if (state.configurationTail === tail) {
        state.configurationTail = null;
        this.releaseEmptyState(sessionId, state);
      }
    });
    return result;
  }

  async resolveColdLaunchSettings(
    projectId: UrlProjectId,
    sessionId: string,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
  ): Promise<{ permissionMode: PermissionMode; modelSettings: ModelSettings }> {
    const metadata = this.options.sessionMetadataService;
    const storedProvider = metadata?.getProvider?.(sessionId);
    const binding = isYaSessionId(sessionId)
      ? metadata?.identities?.resolveYa(sessionId)
      : undefined;
    assertProviderExecutable(
      storedProvider,
      binding?.provider,
      modelSettings?.providerName,
    );
    let providerName =
      modelSettings?.providerName ?? storedProvider ?? binding?.provider;
    if (!providerName && this.options.readSessionProvider) {
      const summary = await this.options.readSessionProvider(
        sessionId,
        projectId,
      );
      providerName = summary?.provider;
      assertProviderExecutable(providerName);
    }
    const saved = metadata?.getMetadata?.(sessionId);
    const durable = metadata?.getEffectiveLaunchSettings(sessionId);
    const explicitRequestedModel =
      modelSettings?.requestedModel ?? modelSettings?.model;
    const legacyRequestedModel = durable
      ? undefined
      : metadata?.getRequestedModel(sessionId);
    const needsRecovery =
      !durable &&
      (permissionMode === undefined ||
        (explicitRequestedModel === undefined &&
          legacyRequestedModel === undefined) ||
        modelSettings?.thinking === undefined);
    let recovered: RecoveredSessionLaunchSettings | undefined;
    if (needsRecovery && this.options.recoverSessionLaunchSettings) {
      try {
        recovered =
          (await this.options.recoverSessionLaunchSettings(
            sessionId,
            projectId,
            providerName,
          )) ?? undefined;
      } catch (error) {
        getLogger().debug(
          {
            event: "session_launch_settings_recovery_failed",
            sessionId,
            projectId,
            provider: providerName,
            error: error instanceof Error ? error.message : String(error),
          },
          "Falling back after session launch settings recovery failed",
        );
      }
    }

    const inheritedRequestedModel = durable
      ? (durable.requestedModel ?? undefined)
      : (legacyRequestedModel ?? recovered?.requestedModel);
    const requestedModel = explicitRequestedModel ?? inheritedRequestedModel;
    const inheritedServiceTier = durable
      ? (durable.serviceTier ?? undefined)
      : recovered?.serviceTier;
    const inheritedThinking = durable
      ? (durable.thinking ?? undefined)
      : recovered?.thinking;
    const inheritedEffort = durable
      ? (durable.effort ?? undefined)
      : (saved?.requestedEffort ?? recovered?.effort);
    const thinkingWasRequested = modelSettings?.thinking !== undefined;

    return {
      permissionMode:
        permissionMode ??
        (durable ? durable.permissionMode : recovered?.permissionMode) ??
        this.options.defaultPermissionMode,
      modelSettings: {
        ...modelSettings,
        providerName,
        recapMode: modelSettings?.recapMode ?? saved?.recapMode,
        recapAfterSeconds:
          modelSettings?.recapAfterSeconds ?? saved?.recapAfterSeconds,
        promptSuggestionMode:
          modelSettings?.promptSuggestionMode ?? saved?.promptSuggestionMode,
        requestedModel: requestedModel ?? undefined,
        model:
          requestedModel && requestedModel !== "default"
            ? requestedModel
            : undefined,
        serviceTier: modelSettings?.serviceTier ?? inheritedServiceTier,
        thinking: modelSettings?.thinking ?? inheritedThinking,
        effort: thinkingWasRequested
          ? modelSettings?.effort
          : (modelSettings?.effort ?? inheritedEffort),
      },
    };
  }

  /** Read a coherent fork source without activating or migrating it. */
  async snapshotLaunchSettings(
    projectId: UrlProjectId,
    sessionId: string,
    providerName: ProviderName,
  ): Promise<EffectiveSessionLaunchSettingsValue> {
    await this.waitForActivation(sessionId);
    return this.enqueueConfiguration(sessionId, async () => {
      const process = this.options.getProcessForSession(sessionId);
      if (process && !process.isTerminated) {
        await this.flushPendingProcessLaunchSettings(process);
        const snapshot = structuredClone(this.processLaunchSettings(process));
        snapshot.requestedModel =
          (process.provider === "codex-oss"
            ? codexOSSModelSelection(process)
            : resolveInheritedForkModel(
                snapshot.requestedModel ?? undefined,
                process.resolvedModel,
                process.model,
              )) ?? snapshot.requestedModel;
        return snapshot;
      }
      const resolved = await this.resolveColdLaunchSettings(
        projectId,
        sessionId,
        undefined,
        { providerName },
      );
      return {
        permissionMode: resolved.permissionMode,
        requestedModel: resolved.modelSettings.requestedModel ?? null,
        serviceTier: resolved.modelSettings.serviceTier ?? null,
        thinking: resolved.modelSettings.thinking ?? null,
        effort: resolved.modelSettings.effort ?? null,
      };
    });
  }

  private processLaunchSettings(
    process: Process,
  ): EffectiveSessionLaunchSettingsValue {
    return {
      permissionMode: process.permissionMode,
      requestedModel: process.requestedModel ?? null,
      serviceTier: process.serviceTier ?? null,
      thinking: process.thinking ?? null,
      effort: process.appliedEffort ?? null,
    };
  }

  private async persistProcessLaunchSettings(process: Process): Promise<void> {
    const state = this.stateFor(process.sessionId);
    const pending: PendingProcessLaunchSettings = {
      processId: process.id,
      value: this.processLaunchSettings(process),
    };
    state.pendingLaunchSettings = pending;
    await this.options.sessionMetadataService?.recordEffectiveLaunchSettings(
      process.sessionId,
      pending.value,
    );
    if (state.pendingLaunchSettings === pending) {
      state.pendingLaunchSettings = null;
      this.releaseEmptyState(process.sessionId, state);
    }
  }

  /** Persist standing policy before its replaceable controller releases ownership. */
  async prepareForServerReload(process: Process): Promise<void> {
    await this.enqueueConfiguration(process.sessionId, async () => {
      await this.persistProcessLaunchSettings(process);
      await this.options.sessionMetadataService?.flushPendingWrites();
    });
  }

  /**
   * Whether durably committed launch settings already match the live process.
   * Used when `prepareForServerReload` times out or fails so reload never
   * detaches a worker under stale permission policy.
   */
  hasMatchingPersistedLaunchSettings(process: Process): boolean {
    const service = this.options.sessionMetadataService;
    if (!service || service.hasPendingMetadataWrite?.(process.sessionId)) {
      return false;
    }
    const persisted = service.getEffectiveLaunchSettings(process.sessionId);
    if (!persisted) return false;
    const live = this.processLaunchSettings(process);
    return (
      persisted.permissionMode === live.permissionMode &&
      persisted.requestedModel === live.requestedModel &&
      persisted.serviceTier === live.serviceTier &&
      thinkingConfigsEqual(
        persisted.thinking ?? undefined,
        live.thinking ?? undefined,
      ) &&
      persisted.effort === live.effort
    );
  }

  private async flushPendingProcessLaunchSettings(
    process: Process,
  ): Promise<void> {
    const pending = this.sessions.get(process.sessionId)?.pendingLaunchSettings;
    if (pending?.processId === process.id) {
      await this.persistProcessLaunchSettings(process);
    }
  }

  private async persistReactivationOverrides(
    process: Process,
    requestedOverrides: SessionReactivationOverrides,
  ): Promise<void> {
    const service = this.options.sessionMetadataService;
    const updates = requestedOverrides.modelSettings;
    if (!service || !updates) return;

    let wroteMetadata = false;
    if (Object.hasOwn(updates, "providerName")) {
      await service.setProvider(process.sessionId, process.provider);
      wroteMetadata = true;
    }
    if (Object.hasOwn(updates, "executor")) {
      await service.setExecutor(process.sessionId, process.executor);
      wroteMetadata = true;
    }
    if (
      Object.hasOwn(updates, "recapMode") ||
      Object.hasOwn(updates, "recapAfterSeconds") ||
      Object.hasOwn(updates, "promptSuggestionMode")
    ) {
      await service.updateMetadata(process.sessionId, {
        ...(Object.hasOwn(updates, "recapMode")
          ? { recapMode: process.recapMode }
          : {}),
        ...(Object.hasOwn(updates, "recapAfterSeconds")
          ? { recapAfterSeconds: process.recapAfterSeconds }
          : {}),
        ...(Object.hasOwn(updates, "promptSuggestionMode")
          ? { promptSuggestionMode: process.promptSuggestionMode }
          : {}),
      });
      wroteMetadata = true;
    }
    if (Object.hasOwn(updates, "sandboxLevel")) {
      await service.setSessionSandbox(process.sessionId, {
        ...persistedSandboxFromProcess(process),
      });
      wroteMetadata = true;
    }
    if (wroteMetadata) {
      await service.flushPendingWrites();
    }
  }

  scheduleLaunchSettingsPersistence(process: Process, setting: string): void {
    if (
      process.isTerminated ||
      this.options.getProcessForSession(process.sessionId) !== process
    ) {
      return;
    }
    const state = this.stateFor(process.sessionId);
    const pending: PendingProcessLaunchSettings = {
      processId: process.id,
      value: this.processLaunchSettings(process),
    };
    state.pendingLaunchSettings = pending;
    void this.enqueueConfiguration(process.sessionId, async () => {
      if (
        state.pendingLaunchSettings !== pending ||
        process.isTerminated ||
        this.options.getProcessForSession(process.sessionId) !== process
      ) {
        return;
      }
      await this.persistProcessLaunchSettings(process);
    }).catch((error) => {
      getLogger().warn(
        {
          event: "session_launch_settings_save_failed",
          sessionId: process.sessionId,
          processId: process.id,
          setting,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to save applied session launch settings",
      );
    });
  }

  discardProcess(process: Process): void {
    const state = this.sessions.get(process.sessionId);
    if (state?.pendingLaunchSettings?.processId === process.id) {
      state.pendingLaunchSettings = null;
      this.releaseEmptyState(process.sessionId, state);
    }
  }

  /**
   * Save a stopping process's applied-but-unsaved launch settings. A
   * scheduled save skips a process that has terminated, so without this a
   * stop right after a setting change (Stop, idle reap, a rewind's abort)
   * relaunches with the settings saved before the change. Call before the
   * process is unregistered. Repeated calls for one process share one save,
   * which runs in the configuration queue, yields to a successor process that
   * owns the session by then, and never rejects: a failed save is logged.
   */
  settleStoppingProcessLaunchSettings(process: Process): Promise<void> {
    const state = this.sessions.get(process.sessionId);
    if (state?.stoppingSettlement?.processId === process.id) {
      return state.stoppingSettlement.done;
    }
    if (!state || state.pendingLaunchSettings?.processId !== process.id) {
      return Promise.resolve();
    }
    const done: Promise<void> = this.enqueueConfiguration(
      process.sessionId,
      async () => {
        const owner = this.options.getProcessForSession(process.sessionId);
        if (owner && owner !== process) return;
        await this.persistProcessLaunchSettings(process);
      },
    )
      .catch((error) => {
        this.discardProcess(process);
        getLogger().warn(
          {
            event: "session_launch_settings_save_failed",
            sessionId: process.sessionId,
            processId: process.id,
            setting: "stop",
            error: error instanceof Error ? error.message : String(error),
          },
          "Failed to save applied session launch settings before stopping",
        );
      })
      .finally(() => {
        if (state.stoppingSettlement?.done === done) {
          state.stoppingSettlement = null;
          this.releaseEmptyState(process.sessionId, state);
        }
      });
    state.stoppingSettlement = { processId: process.id, done };
    return done;
  }

  async persistSuccessfulSessionBoundaryOrAbort(
    process: Process,
  ): Promise<void> {
    try {
      await this.persistProcessLaunchSettings(process);
      await this.options.sessionMetadataService?.setProvider?.(
        process.sessionId,
        process.provider,
      );
      await this.options.onSuccessfulProviderSession?.(
        process.sessionId,
        process.provider,
      );
    } catch (error) {
      await process.abort();
      throw new Error(
        `Failed to persist successful ${process.provider} session boundary: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { cause: error },
      );
    }
  }

  reactivate(request: ReactivateSessionRequest): Promise<Process> {
    return this.enqueueConfiguration(request.sessionId, async () => {
      const existing = this.options.getProcessForSession(request.sessionId);
      if (existing) {
        if (!existing.isTerminated) {
          const reconciled = await this.reconcileProcess(
            existing,
            request.projectPath,
            request.modelSettings,
            request.requestedOverrides,
          );
          await this.persistReactivationOverrides(
            reconciled,
            request.requestedOverrides,
          );
          return reconciled;
        }
        this.options.unregisterProcess(existing);
      }

      const activeActivation = this.sessions.get(request.sessionId)?.activation;
      if (activeActivation) {
        const activated = await activeActivation;
        const reconciled = await this.reconcileProcess(
          activated,
          request.projectPath,
          request.modelSettings,
          request.requestedOverrides,
        );
        await this.persistReactivationOverrides(
          reconciled,
          request.requestedOverrides,
        );
        return reconciled;
      }

      const activated = await this.startActivation(
        request.sessionId,
        async () => {
          const raced = this.options.getProcessForSession(request.sessionId);
          if (raced) {
            if (!raced.isTerminated) {
              return this.reconcileProcess(
                raced,
                request.projectPath,
                request.modelSettings,
                request.requestedOverrides,
              );
            }
            this.options.unregisterProcess(raced);
          }
          await request.prepareColdActivation();
          const resolved = await this.resolveColdLaunchSettings(
            request.projectId,
            request.sessionId,
            request.permissionMode,
            request.modelSettings,
          );
          return request.launchCold(resolved);
        },
      );
      await this.persistReactivationOverrides(
        activated,
        request.requestedOverrides,
      );
      return activated;
    });
  }

  async reconfigureProcess(
    processId: string,
    updates: ModelSettings,
  ): Promise<Process | null> {
    const process = this.options.getProcess(processId);
    if (
      !process ||
      process.isTerminated ||
      process.hasUnverifiedProviderOwnership
    ) {
      return null;
    }

    return this.enqueueConfiguration(process.sessionId, async () => {
      const current = this.options.getProcess(processId);
      if (
        !current ||
        current.isTerminated ||
        current.hasUnverifiedProviderOwnership
      ) {
        return null;
      }
      let effectiveUpdates = updates;
      let antigravityModels:
        | Awaited<ReturnType<Process["supportedModels"]>>
        | undefined;
      if (current.provider === "antigravity") {
        antigravityModels = await current.supportedModels();
        if (Object.hasOwn(updates, "model") && updates.model) {
          const split = splitAntigravityLegacyModel(
            updates.model,
            antigravityModels,
          );
          if (split?.embeddedEffort) {
            const hasExplicitThinking =
              Object.hasOwn(updates, "thinking") ||
              Object.hasOwn(updates, "effort");
            effectiveUpdates = {
              ...updates,
              model: split.modelId,
              requestedModel: split.modelId,
              ...(!hasExplicitThinking ? { effort: split.embeddedEffort } : {}),
            };
          }
        }
      }
      const configuration = await this.resolveProcessModelConfiguration(
        current,
        effectiveUpdates,
      );
      const changes = this.modelConfigurationChanges(configuration);
      if (changes.length === 0 && configuration.dynamicChange === null) {
        await this.flushPendingProcessLaunchSettings(current);
        return current;
      }

      if (
        current.provider === "antigravity" &&
        configuration.nextEffort !== undefined &&
        antigravityModels?.length
      ) {
        const targetId =
          configuration.nextModel ??
          (configuration.nextRequestedModel === "default"
            ? "default"
            : (current.resolvedModel ?? "default"));
        const targetInfo = antigravityModels.find(
          (candidate) => candidate.id === targetId,
        );
        if (
          targetInfo &&
          (targetInfo.supportsEffort === false ||
            (targetInfo.supportedEffortLevels?.length &&
              !targetInfo.supportedEffortLevels.includes(
                configuration.nextEffort,
              )))
        ) {
          throw new Error(
            `Thinking level "${configuration.nextEffort}" is not offered for model "${targetInfo.name}"`,
          );
        }
      }

      await this.options.validateSessionSettings?.(
        current.sessionId,
        configuration.nextModel,
        {
          thinking: configuration.nextThinking,
          effort: configuration.nextEffort,
          serviceTier: configuration.nextServiceTier,
        },
      );
      if (configuration.dynamicChange !== null) {
        const changed = await this.applyDynamicModelConfiguration(
          current,
          configuration,
        );
        if (!changed) return null;
        await this.persistProcessLaunchSettings(current);
        return current;
      }

      if (current.state.type !== "idle") {
        throw new SessionConfigurationConflictError(changes);
      }
      return this.options.restartProcess(
        current,
        current.projectPath,
        current.permissionMode,
        this.restartSettingsForProcess(
          current,
          configuration,
          effectiveUpdates,
        ),
      );
    });
  }

  private async resolveProcessModelConfiguration(
    process: Process,
    updates: ModelSettings,
  ): Promise<ProcessModelConfiguration> {
    const hasModelUpdate = Object.hasOwn(updates, "model");
    const hasRequestedModelUpdate = Object.hasOwn(updates, "requestedModel");
    const hasServiceTierUpdate = Object.hasOwn(updates, "serviceTier");
    const hasThinkingUpdate = Object.hasOwn(updates, "thinking");
    const hasEffortUpdate = Object.hasOwn(updates, "effort");

    const currentRequestedModel = process.requestedModel ?? null;
    const nextRequestedModel = hasRequestedModelUpdate
      ? (updates.requestedModel ?? null)
      : hasModelUpdate
        ? (updates.model ?? null)
        : currentRequestedModel;
    const nextModel = hasModelUpdate
      ? updates.model
      : nextRequestedModel && nextRequestedModel !== "default"
        ? nextRequestedModel
        : undefined;
    const nextServiceTier = hasServiceTierUpdate
      ? updates.serviceTier
      : process.serviceTier;
    const nextThinking = hasThinkingUpdate
      ? updates.thinking
      : process.thinking;
    const nextEffort = hasEffortUpdate ? updates.effort : process.effort;

    const modelChanged =
      (hasModelUpdate || hasRequestedModelUpdate) &&
      nextRequestedModel !== currentRequestedModel;
    const serviceTierChanged =
      hasServiceTierUpdate && nextServiceTier !== process.serviceTier;
    const normalizedAntigravityThinking =
      process.provider === "antigravity" &&
      process.thinking === undefined &&
      nextThinking?.type === "adaptive";
    const thinkingChanged =
      hasThinkingUpdate &&
      !thinkingConfigsEqual(process.thinking, nextThinking) &&
      !normalizedAntigravityThinking;
    const effortChanged =
      hasEffortUpdate && nextEffort !== process.appliedEffort;

    let dynamicChange: ProcessModelConfiguration["dynamicChange"] = null;
    const canSwitchModelNow =
      process.supportsSetModel &&
      (process.getProviderRuntimeStatus()?.kind !== "retrying" ||
        process.supportsInterrupt) &&
      // A gateway session's endpoint is fixed at spawn; another service's
      // model is reached by restarting, never by a live switch.
      (process.provider !== "codex-oss" ||
        !modelChanged ||
        (nextModel !== undefined &&
          nextModel !== "default" &&
          (await codexOSSProvider.resolveLaunchGatewayRoute(nextModel))
            ?.serviceId === process.gatewayServiceId)) &&
      (process.provider !== "claude-gateway" ||
        ClaudeGatewayProvider.serviceIdForModel(nextModel) ===
          (process.gatewayServiceId ??
            ClaudeGatewayProvider.serviceIdForModel(
              process.requestedModel ?? process.model,
            )));
    if (
      process.provider === "antigravity" &&
      (modelChanged ||
        (process.configurationHeld && (hasModelUpdate || hasEffortUpdate))) &&
      !serviceTierChanged &&
      !thinkingChanged &&
      canSwitchModelNow &&
      process.supportsEffortChange
    ) {
      dynamicChange = "model-and-effort";
    } else if (
      modelChanged &&
      !serviceTierChanged &&
      !thinkingChanged &&
      !effortChanged &&
      canSwitchModelNow
    ) {
      dynamicChange = "model";
    } else if (
      !modelChanged &&
      !serviceTierChanged &&
      thinkingChanged &&
      !effortChanged &&
      canApplyThinkingConfigDynamically(process.thinking, nextThinking) &&
      process.supportsThinkingModeChange
    ) {
      dynamicChange = "thinking";
    } else if (
      !modelChanged &&
      !serviceTierChanged &&
      !thinkingChanged &&
      effortChanged &&
      process.supportsEffortChange
    ) {
      dynamicChange = "effort";
    } else if (
      !modelChanged &&
      serviceTierChanged &&
      !thinkingChanged &&
      !effortChanged &&
      process.supportsServiceTierChange
    ) {
      dynamicChange = "serviceTier";
    }

    return {
      nextModel,
      nextRequestedModel,
      nextServiceTier,
      nextThinking,
      nextEffort,
      modelChanged,
      serviceTierChanged,
      thinkingChanged,
      effortChanged,
      dynamicChange,
    };
  }

  private modelConfigurationChanges(
    configuration: ProcessModelConfiguration,
  ): string[] {
    return [
      configuration.modelChanged ? "model" : undefined,
      configuration.serviceTierChanged ? "service tier" : undefined,
      configuration.thinkingChanged ? "thinking" : undefined,
      configuration.effortChanged ? "effort" : undefined,
    ].filter((change): change is string => change !== undefined);
  }

  private async applyDynamicModelConfiguration(
    process: Process,
    configuration: ProcessModelConfiguration,
  ): Promise<boolean> {
    const syncNormalizedAntigravityThinking = () => {
      if (
        process.provider === "antigravity" &&
        process.thinking === undefined &&
        configuration.nextThinking?.type === "adaptive"
      ) {
        // Preserve appliedEffort so a queued mid-turn effort is never written
        // into persisted applied state before the provider accepts it.
        process.updateThinkingConfig(
          configuration.nextThinking,
          process.appliedEffort,
        );
      }
    };
    switch (configuration.dynamicChange) {
      case "model": {
        const changed = await process.setModel(
          configuration.nextModel,
          configuration.nextRequestedModel,
        );
        if (changed) syncNormalizedAntigravityThinking();
        return changed;
      }
      case "model-and-effort":
        return process.setModelAndEffort({
          model: configuration.nextModel,
          requestedModel: configuration.nextRequestedModel,
          thinking: configuration.nextThinking,
          effort: configuration.nextEffort,
        });
      case "thinking": {
        const tokens =
          configuration.nextThinking?.type === "disabled" ? undefined : 1;
        const changed = await process.setMaxThinkingTokens(tokens);
        if (changed) {
          process.updateThinkingConfig(
            configuration.nextThinking,
            configuration.nextEffort,
          );
        }
        return changed;
      }
      case "effort": {
        const changed = await process.setEffort(configuration.nextEffort);
        if (changed) syncNormalizedAntigravityThinking();
        return changed;
      }
      case "serviceTier":
        return process.setServiceTier(configuration.nextServiceTier);
      case null:
        return false;
    }
  }

  /** Settings that start `process` again exactly as it runs now. */
  relaunchSettings(process: Process, updates: ModelSettings): ModelSettings {
    const { requestedModel } = process;
    return this.restartSettingsForProcess(
      process,
      {
        nextModel: requestedModel === "default" ? undefined : requestedModel,
        nextRequestedModel: requestedModel ?? null,
        nextServiceTier: process.serviceTier,
        nextThinking: process.thinking,
        nextEffort: process.effort,
      },
      updates,
    );
  }

  private restartSettingsForProcess(
    process: Process,
    configuration: Pick<
      ProcessModelConfiguration,
      | "nextModel"
      | "nextRequestedModel"
      | "nextServiceTier"
      | "nextThinking"
      | "nextEffort"
    >,
    updates: ModelSettings,
  ): ModelSettings {
    return {
      ...updates,
      model: configuration.nextModel,
      requestedModel: configuration.nextRequestedModel ?? undefined,
      serviceTier: configuration.nextServiceTier,
      thinking: configuration.nextThinking,
      effort: configuration.nextEffort,
      compactAtContextPercent:
        updates.compactAtContextPercent ?? process.compactAtContextPercent,
      compactAtContextWindow:
        updates.compactAtContextWindow ?? process.compactAtContextWindow,
      forceYaOrchestratedCompaction:
        updates.forceYaOrchestratedCompaction ??
        process.forceYaOrchestratedCompaction,
      claudeAutoCompactPercentOverride:
        updates.claudeAutoCompactPercentOverride ??
        process.launchCompactPercentOverride,
      providerName: updates.providerName ?? process.provider,
      executor: Object.hasOwn(updates, "executor")
        ? updates.executor
        : process.executor,
      permissions: Object.hasOwn(updates, "permissions")
        ? updates.permissions
        : process.permissions,
      recapMode: updates.recapMode ?? process.recapMode,
      recapAfterSeconds: updates.recapAfterSeconds ?? process.recapAfterSeconds,
      promptSuggestionMode:
        updates.promptSuggestionMode ?? process.promptSuggestionMode,
      helperSideModel: updates.helperSideModel ?? process.helperSideModel,
      sandboxLevel:
        updates.sandboxLevel ?? process.sandboxEnforcement?.effective,
      sandboxNetworkFirewall:
        updates.sandboxNetworkFirewall ??
        process.sandboxEnforcement?.networkFirewall,
      sandboxStateKey: updates.sandboxStateKey ?? process.sandboxStateKey,
    };
  }

  private async reconcileProcess(
    process: Process,
    projectPath: string,
    coldSettings: ModelSettings | undefined,
    requestedOverrides: SessionReactivationOverrides,
  ): Promise<Process> {
    this.options.assertProviderOwnershipSettled(process, "reactivate");
    const updates = requestedOverrides.modelSettings ?? {};
    const configuration = await this.resolveProcessModelConfiguration(
      process,
      updates,
    );
    const desiredPermissionMode =
      requestedOverrides.permissionMode ?? process.permissionMode;
    const desiredProvider = Object.hasOwn(updates, "providerName")
      ? (updates.providerName ?? process.provider)
      : process.provider;
    const desiredExecutor = Object.hasOwn(updates, "executor")
      ? updates.executor
      : process.executor;
    const desiredPermissions = Object.hasOwn(updates, "permissions")
      ? updates.permissions
      : process.permissions;
    const desiredSandboxLevel = Object.hasOwn(updates, "sandboxLevel")
      ? (updates.sandboxLevel ?? "none")
      : (process.sandboxEnforcement?.effective ?? "none");
    const desiredSandboxStateKey = Object.hasOwn(updates, "sandboxStateKey")
      ? updates.sandboxStateKey
      : process.sandboxStateKey;
    const desiredSandboxNetworkFirewall =
      desiredSandboxLevel === "project-write" &&
      (Object.hasOwn(updates, "sandboxNetworkFirewall")
        ? updates.sandboxNetworkFirewall !== false
        : process.sandboxEnforcement?.networkFirewall !== false);
    const desiredPromptSuggestionMode = Object.hasOwn(
      updates,
      "promptSuggestionMode",
    )
      ? (updates.promptSuggestionMode ?? "off")
      : process.promptSuggestionMode;
    const desiredRecapMode = Object.hasOwn(updates, "recapMode")
      ? (updates.recapMode ?? "off")
      : process.recapMode;
    const desiredRecapAfterSeconds = Object.hasOwn(updates, "recapAfterSeconds")
      ? (updates.recapAfterSeconds ?? DEFAULT_RECAP_AFTER_SECONDS)
      : process.recapAfterSeconds;
    const desiredHelperSideModel = Object.hasOwn(updates, "helperSideModel")
      ? updates.helperSideModel || HELPER_SIDE_MODEL_CHEAPEST
      : process.helperSideModel;

    const sandboxError = getSessionSandboxSettingsError(
      desiredSandboxLevel,
      desiredRecapMode,
    );
    if (sandboxError) throw new Error(sandboxError);

    const restartChanges = [
      desiredProvider !== process.provider ? "provider" : undefined,
      desiredExecutor !== process.executor ? "executor" : undefined,
      !permissionRulesEqual(desiredPermissions, process.permissions)
        ? "permission rules"
        : undefined,
      desiredSandboxLevel !==
        (process.sandboxEnforcement?.effective ?? "none") ||
      (desiredSandboxLevel === "project-write" &&
        desiredSandboxStateKey !== undefined &&
        desiredSandboxStateKey !== process.sandboxStateKey) ||
      (desiredSandboxLevel === "project-write" &&
        desiredSandboxNetworkFirewall !==
          (process.sandboxEnforcement?.networkFirewall !== false))
        ? "sandbox"
        : undefined,
      desiredPromptSuggestionMode !== process.promptSuggestionMode
        ? "prompt suggestions"
        : undefined,
      configuration.dynamicChange === null
        ? this.modelConfigurationChanges(configuration)
        : [],
    ]
      .flat()
      .filter((change): change is string => change !== undefined);

    if (restartChanges.length > 0) {
      if (process.state.type !== "idle") {
        throw new SessionConfigurationConflictError(restartChanges);
      }
      const restartSettings = this.restartSettingsForProcess(
        process,
        configuration,
        {
          ...coldSettings,
          ...updates,
          providerName: desiredProvider,
          executor: desiredExecutor,
          permissions: desiredPermissions,
          promptSuggestionMode: desiredPromptSuggestionMode,
          recapMode: desiredRecapMode,
          recapAfterSeconds: desiredRecapAfterSeconds,
          helperSideModel: desiredHelperSideModel,
          sandboxLevel: desiredSandboxLevel,
          sandboxNetworkFirewall: desiredSandboxNetworkFirewall,
          sandboxStateKey: desiredSandboxStateKey,
        },
      );
      const replacement = await this.options.restartProcess(
        process,
        projectPath,
        desiredPermissionMode,
        restartSettings,
      );
      if (!replacement) {
        throw new Error(
          "Provider does not support the requested configuration",
        );
      }
      return replacement;
    }

    const modelChanges = this.modelConfigurationChanges(configuration);
    if (modelChanges.length > 0 || configuration.dynamicChange !== null) {
      const changed = await this.applyDynamicModelConfiguration(
        process,
        configuration,
      );
      if (!changed) {
        throw new Error("Provider did not apply the requested configuration");
      }
    }

    const permissionChanged = desiredPermissionMode !== process.permissionMode;
    if (permissionChanged) {
      process.setPermissionMode(desiredPermissionMode);
    }
    const recapChanged =
      desiredRecapMode !== process.recapMode ||
      desiredRecapAfterSeconds !== process.recapAfterSeconds ||
      desiredHelperSideModel !== process.helperSideModel;
    if (recapChanged) {
      process.setRecapConfig({
        recapMode: desiredRecapMode,
        recapAfterSeconds: desiredRecapAfterSeconds,
        helperSideModel: desiredHelperSideModel,
      });
    }

    const pending = this.sessions.get(process.sessionId)?.pendingLaunchSettings;
    if (
      modelChanges.length > 0 ||
      permissionChanged ||
      pending?.processId === process.id
    ) {
      await this.persistProcessLaunchSettings(process);
    }
    return process;
  }
}
