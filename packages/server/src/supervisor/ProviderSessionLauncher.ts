import type { AgentApiReach } from "../agent-api/command-instructions.js";
import {
  AGENT_SERVER_TOKEN_ENV,
  type AgentServerAccess,
} from "../auth/AgentServerTokens.js";
import { getLogger } from "../logging/logger.js";
import type { ProjectDisplayNameResolver } from "../projects/paths.js";
import type { ClaudeGoalSnapshot } from "../sdk/providers/claude-goal.js";
import { listHostedProviderRuntimes } from "../sdk/providers/provider-runtime-host.js";
import type {
  AgentProvider,
  AgentSession,
  StartSessionOptions,
} from "../sdk/providers/types.js";
import { assertProviderSupported } from "../sdk/providers/unsupported-provider.js";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import {
  RouterRefusedBeforeProvider,
  RouterUnavailable,
} from "../services/AgentAuthRouter.js";
import { validateRouterLaunchSelection } from "../services/router-launch-selection.js";
import type { PrepareSessionSandboxOptions } from "../session-sandbox.js";
import { observeAntigravitySummaries } from "../sessions/antigravity-summary-observation.js";
import { boundProcessIdentity } from "../sessions/creation-process-identity.js";
import type { AgentAccessLeases } from "./AgentAccessLeases.js";
import {
  Process,
  type ManagedProcessIdentity,
  type ProcessConstructorOptions,
} from "./Process.js";
import type { ProcessEventObserver } from "./ProcessEventObserver.js";
import type { SessionActivationCoordinator } from "./SessionActivationCoordinator.js";
import type { TerminalProviderStatuses } from "./TerminalProviderStatuses.js";
import {
  resolveLaunchCompactPercentOverride,
  resolveNativeCompactTokenLimit,
} from "./compact-threshold.js";
import type { IdleWorkerReclaimer } from "./idle-worker-reclaim.js";
import {
  instructionLaunchOptions,
  type InstructionLaunchDeps,
} from "./instruction-launch-options.js";
import { launchAdmissionTier } from "./launch-admission-tier.js";
import type { ModelSettings } from "./model-settings.js";
import {
  consumePendingRewind,
  resolveLaunchTruncation,
} from "./pending-rewind.js";
import { resolvePromptSuggestionMode } from "./prompt-suggestion-launch.js";
import {
  prepareProviderSessionSandbox,
  reserveLocalMemory,
} from "./provider-launch-admission.js";
import { resolveProviderLaunchModel } from "./providerLaunchModel.js";
import { queueProcessMessage } from "./queue-process-message.js";
import { queueAfterResumeCompaction } from "./resume-compaction.js";
import type { ResumeTruncation } from "./resume-truncation.js";
import {
  STARTUP_INCOMPLETE,
  apiIdleTimeout,
  SessionMessageRejectedError,
  type ManagedProviderLaunch,
} from "./session-launch-contract.js";
import { persistProcessSandboxOrAbort } from "./session-sandbox-persistence.js";
import {
  RetryableSessionLaunchError,
  settleProviderStart,
} from "./session-worker-launches.js";
import { sessionMcpAccess } from "./session-mcp-access.js";
import { newSessionSandboxOptions } from "./settled-session-launch.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import { listedProjectId } from "../metadata/session-working-project.js";
import {
  isYaSessionId,
  parseNativeSessionId,
  readGoalDetails,
  type PromptSuggestionMode,
  type ProviderName,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { randomUUID } from "node:crypto";

const TURN_EFFORT_PROVIDERS: readonly ProviderName[] = [
  "codex",
  "claude",
  "claude-gateway",
  "claude-ollama",
];

/** The provider environment that hands a launch its operator API token. */
function agentServerEnvironment(
  access: AgentServerAccess | undefined,
): Record<string, string> | undefined {
  return access ? { [AGENT_SERVER_TOKEN_ENV]: access.token } : undefined;
}

export interface SupervisorLaunchHost
  extends Pick<
    SupervisorOptions,
    | "agentAuthRouter"
    | "agentSessionsWithoutMcp"
    | "eventBus"
    | "getAgentApiAccess"
    | "getClaudeSteerBackgroundBashSettings"
    | "getLimitedUserInstructions"
    | "getSessionChildEnv"
    | "resolveNativeSessionSource"
    | "sandboxStateRoot"
    | "sessionInput"
    | "sessionMetadataService"
    | "sessionQueuePersistenceService"
    | "toolResultMediaStore"
  > {
  /** Live processes; local memory admission is budgeted per map. */
  processes: ReadonlyMap<string, Process>;
  provider: AgentProvider | null;
  defaultPermissionMode: PermissionMode;
  projectDisplayName: ProjectDisplayNameResolver;
  instructionOptions: InstructionLaunchDeps;
  instructionSessions: Map<Process, AgentSession>;
  idleReclaimer: Pick<IdleWorkerReclaimer, "admission">;
  activation: Pick<
    SessionActivationCoordinator,
    "persistSuccessfulSessionBoundaryOrAbort" | "resolveColdLaunchSettings"
  >;
  agentAccess: AgentAccessLeases;
  observer: ProcessEventObserver;
  terminalStatuses: Pick<TerminalProviderStatuses, "get">;
  configureIdleReap(process: Process, apiTimeout?: number | "cache"): void;
  resolveProvider(modelSettings?: ModelSettings): AgentProvider | null;
  hostedSavedLaunch(
    sessionId: string,
  ): Promise<ManagedProviderLaunch | undefined>;
  shouldRetainIdleProcess(sessionId: string): boolean;
  isAutomationPausedUntilUserTurn(sessionId: string): boolean;
  registerProcess(process: Process, isNewSession: boolean): void;
  unregisterProcess(process: Process): void;
}

type ProviderResume = Awaited<
  ReturnType<ProviderSessionLauncher["providerResumeAddress"]>
>;

/** Everything settled about a launch before its provider starts. */
interface ProviderLaunchPlan {
  projectPath: string;
  projectId: UrlProjectId;
  message: UserMessage | undefined;
  resumeSessionId: string | undefined;
  modelSettings: ModelSettings | undefined;
  provider: AgentProvider;
  requireProviderSessionId: boolean;
  managedLaunch: ManagedProviderLaunch | undefined;
  managedIdentity: ManagedProcessIdentity | undefined;
  resume: ProviderResume;
  /** Attach to a surviving owner; never start another one. */
  retainedOnly: boolean;
  effectiveMode: PermissionMode;
  promptSuggestionMode: PromptSuggestionMode;
  compactAtContextTokenLimit: number | undefined;
  launchCompactPercentOverride: number | undefined;
  sessionId: string;
  sessionSandboxOptions: PrepareSessionSandboxOptions;
  sessionSandbox: ManagedProviderLaunch["sessionSandbox"];
  sandboxed: boolean;
  truncation: ResumeTruncation;
  routerLaunch: StartSessionOptions["routerLaunch"];
}

/** The API access one launch was given, and when it was given. */
interface LaunchApiAccess {
  serverAccess: AgentServerAccess | undefined;
  agentApi: ReturnType<AgentAccessLeases["agentApiForLaunch"]>;
  agentApiEpoch: number;
  peerApiEpoch: number;
}

interface ProcessHolder {
  process: Process | null;
}

/** Refuse router settings that are malformed or that this launch cannot use. */
function assertRouterLaunchSettings(
  modelSettings: ModelSettings | undefined,
  providerName: ProviderName,
): void {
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
      providerName !== "claude")
  )
    throw new Error("Invalid router connector option");
}

/**
 * Starts provider sessions: settles what a launch runs with, admits it,
 * starts the provider, and hands over a registered process or cleans up.
 */
export class ProviderSessionLauncher {
  constructor(private readonly host: SupervisorLaunchHost) {}

  async startProviderSession(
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
      this.host.sessionMetadataService?.creations &&
      !managedLaunch
    )
      throw new Error("New native sessions require an admitted execution");
    const activeProvider = this.launchableProvider(
      provider,
      message,
      managedLaunch,
      retainedRuntimeOnly,
    );
    const resume = managedLaunch?.runtime
      ? undefined
      : await this.providerResumeAddress(
          resumeSessionId,
          projectPath,
          activeProvider,
        );
    const retainedOnly = retainedRuntimeOnly || !!resume?.retainedRuntimeOnly;
    const idlePolicy = managedLaunch
      ? managedLaunch.apiIdleTimeout
      : resumeSessionId && isYaSessionId(resumeSessionId)
        ? apiIdleTimeout(
            this.host.sessionMetadataService?.creations?.getForSession(
              resumeSessionId,
            ),
          )
        : undefined;
    if (!retainedOnly && !(resumeSessionId && managedLaunch?.runtime))
      modelSettings = await resolveProviderLaunchModel(
        activeProvider,
        modelSettings,
        Boolean(resumeSessionId),
      );
    const settled = await this.settleLaunchPlan({
      projectPath,
      projectId,
      message,
      resumeSessionId,
      modelSettings,
      provider: activeProvider,
      requireProviderSessionId,
      managedLaunch,
      managedIdentity: managedLaunch?.identity ?? resume?.identity,
      resume,
      retainedOnly,
      effectiveMode: permissionMode ?? this.host.defaultPermissionMode,
    });
    const serverAccess = this.host.agentAccess.agentServerAccessForLaunch(
      settled.sandboxed,
    );
    const plan: ProviderLaunchPlan = {
      ...settled,
      truncation: resolveLaunchTruncation(
        this.host,
        resumeSessionId,
        activeProvider.name,
        modelSettings,
      ),
      routerLaunch: await this.launchRouter(settled),
    };

    const processHolder: ProcessHolder = { process: null };
    let startedProviderAbort: AgentSession["abort"] | undefined;
    let releaseMemory: ((started?: boolean) => void) | undefined;
    try {
      const admissionTier = launchAdmissionTier(modelSettings, message);
      const authorize = async () => {
        await managedLaunch?.authorize();
        await authorizeResume?.();
      };
      const admit = this.host.idleReclaimer.admission({
        admissionTier,
        beforeRetry: authorize,
      });
      releaseMemory = await admit(() =>
        reserveLocalMemory(this.host.processes, activeProvider, admissionTier),
      );
      const api: LaunchApiAccess = {
        serverAccess,
        agentApiEpoch: this.host.agentAccess.agentApiEpoch,
        agentApi: this.host.agentAccess.agentApiForLaunch(plan.sandboxed),
        peerApiEpoch: this.host.agentAccess.peerApiEpoch,
      };
      const instructions = await instructionLaunchOptions(
        this.host.instructionOptions,
        activeProvider.name,
        resumeSessionId,
        projectId,
        Boolean(plan.sessionSandbox),
        modelSettings,
        plan.managedIdentity?.sessionId,
        retainedOnly,
      );
      await authorize();
      resume?.identity?.assertInputAdmission();
      if (message) plan.managedIdentity?.assertInputAdmission();
      const startOptions: StartSessionOptions = {
        admissionTier,
        ...instructions,
        ...sessionMcpAccess(
          this.host.sessionMetadataService,
          resumeSessionId ?? plan.managedIdentity?.sessionId,
          this.host.agentSessionsWithoutMcp?.(),
        ),
        ...this.providerStartOptions(plan, api),
        ...this.providerCallbacks(plan, processHolder),
      };
      const result = await settleProviderStart(
        admit(() => activeProvider.startSession(startOptions)),
        retryProviderStartupFailure || requireProviderSessionId,
      );
      startedProviderAbort = result.abort;

      const process = new Process(
        result.iterator,
        this.processOptions(plan, result, api),
      );
      processHolder.process = process;
      this.host.agentAccess.holdAgentServerAccess(process, serverAccess);
      this.host.agentAccess.holdAgentApiSession(
        process,
        result,
        api.agentApiEpoch,
        api.peerApiEpoch,
      );
      this.host.instructionSessions.set(process, result);
      this.host.observer.observeProcessEvents(process);
      result.activateCallbacks?.();
      await this.completeStartup(process, plan);
      // In particular, zero must never fire in the initial idle state before
      // the first input has been queued and ownership registered.
      this.host.configureIdleReap(process, idlePolicy);
      return process;
    } catch (error) {
      await this.abandonStartup(
        plan,
        processHolder.process,
        startedProviderAbort,
      );
      throw error;
    } finally {
      releaseMemory?.(startedProviderAbort !== undefined);
    }
  }

  private launchableProvider(
    provider: AgentProvider | undefined,
    message: UserMessage | undefined,
    managedLaunch: ManagedProviderLaunch | undefined,
    retainedRuntimeOnly: boolean,
  ): AgentProvider {
    const activeProvider = provider ?? this.host.provider;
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
      !TURN_EFFORT_PROVIDERS.includes(activeProvider.name)
    ) {
      throw new Error(
        "This provider does not support one-turn effort modifiers",
      );
    }
    return activeProvider;
  }

  /** Settle the launch's compaction limits, identity and sandbox. */
  private async settleLaunchPlan(
    launch: Omit<
      ProviderLaunchPlan,
      | "compactAtContextTokenLimit"
      | "launchCompactPercentOverride"
      | "promptSuggestionMode"
      | "routerLaunch"
      | "sandboxed"
      | "sessionId"
      | "sessionSandbox"
      | "sessionSandboxOptions"
      | "truncation"
    >,
  ): Promise<Omit<ProviderLaunchPlan, "routerLaunch" | "truncation">> {
    const { provider, modelSettings, resumeSessionId } = launch;
    const promptSuggestionMode = resolvePromptSuggestionMode(
      modelSettings?.promptSuggestionMode,
      provider,
    );
    const compactAtContextTokenLimit = resolveNativeCompactTokenLimit(
      provider,
      modelSettings,
    );
    const launchCompactPercentOverride = resolveLaunchCompactPercentOverride(
      provider,
      modelSettings,
    );
    const sessionId =
      launch.managedIdentity?.sessionId ?? resumeSessionId ?? randomUUID();
    const sessionSandboxOptions = newSessionSandboxOptions(
      this.host,
      provider.name,
      launch.projectPath,
      modelSettings,
      resumeSessionId,
    );
    const sessionSandbox =
      launch.managedLaunch?.sessionSandbox ??
      (await prepareProviderSessionSandbox(sessionSandboxOptions));
    return {
      ...launch,
      promptSuggestionMode,
      compactAtContextTokenLimit,
      launchCompactPercentOverride,
      sessionId,
      sessionSandboxOptions,
      sessionSandbox,
      sandboxed:
        Boolean(sessionSandbox) ||
        modelSettings?.sandboxLevel === "project-write",
    };
  }

  private async launchRouter({
    sessionId,
    provider,
    modelSettings,
    sessionSandboxOptions,
  }: Omit<ProviderLaunchPlan, "routerLaunch" | "truncation">): Promise<
    StartSessionOptions["routerLaunch"]
  > {
    const routed =
      validateRouterLaunchSelection(modelSettings) ||
      this.host.sessionMetadataService?.getMetadata(sessionId)?.routerBinding;
    if (routed && sessionSandboxOptions?.level === "project-write") {
      throw new Error(
        "Router sessions require a local unsandboxed owner launch",
      );
    }
    assertRouterLaunchSettings(modelSettings, provider.name);
    if (routed && !this.host.agentAuthRouter)
      throw new Error("Router integration unavailable");
    return this.host.agentAuthRouter
      ?.launch(
        sessionId,
        provider.name,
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
  }

  private providerStartOptions(plan: ProviderLaunchPlan, api: LaunchApiAccess) {
    const {
      managedLaunch,
      managedIdentity,
      modelSettings,
      resume,
      resumeSessionId,
    } = plan;
    return {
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
      retainedRuntimeOnly: plan.retainedOnly || undefined,
      routerLaunch: plan.routerLaunch,
      machineControl: modelSettings?.machineControl,
      cwd: plan.projectPath,
      resumeSessionId: resume?.source?.native.id ?? resumeSessionId,
      newSessionId:
        resumeSessionId ||
        (managedLaunch && !plan.provider.acceptsChosenSessionId)
          ? undefined
          : plan.sessionId,
      clientName: modelSettings?.clientName,
      resumeSessionAt: plan.truncation.resumeSessionAt,
      resumeDropsTurn: plan.truncation.resumeDropsTurn,
      permissionMode: plan.effectiveMode,
      model: modelSettings?.model,
      serviceTier: modelSettings?.serviceTier,
      thinking: modelSettings?.thinking,
      effort: modelSettings?.effort,
      ...(plan.compactAtContextTokenLimit === undefined
        ? {}
        : { compactAtContextTokenLimit: plan.compactAtContextTokenLimit }),
      ...(plan.launchCompactPercentOverride === undefined
        ? {}
        : { launchCompactPercentOverride: plan.launchCompactPercentOverride }),
      claudeSteerBackgroundBash:
        this.host.getClaudeSteerBackgroundBashSettings?.(),
      restoredGoal: this.readRestoredGoal(resumeSessionId),
      remoteEnv: modelSettings?.remoteEnv,
      getSessionChildEnv: this.host.getSessionChildEnv,
      agentServerEnvironment: agentServerEnvironment(api.serverAccess),
      ...api.agentApi,
      sessionSandbox: plan.sessionSandbox,
      sessionSandboxOptions: plan.sessionSandboxOptions,
    } satisfies Partial<StartSessionOptions>;
  }

  /** Provider callbacks that reach the process once it exists. */
  private providerCallbacks(
    plan: ProviderLaunchPlan,
    processHolder: ProcessHolder,
  ) {
    return {
      shouldEmitLiveDeltas: () =>
        processHolder.process?.hasLiveDeltaSubscribers() ?? false,
      onPermissionModeApplied: (mode) =>
        processHolder.process?.setAppliedPermissionMode(mode),
      onProviderRetentionChange: () =>
        this.host.observer.handleProviderRetentionChanged(processHolder),
      ...(plan.provider.name === "antigravity" && {
        observeAntigravitySummaries: observeAntigravitySummaries.bind(
          null,
          this.host.eventBus,
        ),
      }),
      onToolApproval: async (toolName, input, opts) => {
        if (!processHolder.process) {
          return { behavior: "deny", message: "Process not ready" };
        }
        return processHolder.process.handleToolApproval(toolName, input, opts);
      },
    } satisfies Partial<StartSessionOptions>;
  }

  private processOptions(
    plan: ProviderLaunchPlan,
    result: AgentSession,
    api: LaunchApiAccess,
  ): ProcessConstructorOptions {
    const { modelSettings, projectId, resumeSessionId, sessionSandbox } = plan;
    const apiReach = this.agentApiReach(plan, result, api);
    return {
      projectPath: plan.projectPath,
      projectId,
      sessionId: plan.sessionId,
      managedIdentity: plan.managedIdentity,
      // Startup can span timers even when the server limit is zero.
      idleTimeoutMs: -1,
      projectDisplayName: this.host.projectDisplayName,
      listedProjectId: (id) =>
        listedProjectId(this.host.sessionMetadataService, id),
      initialState: result.initialTurnState ?? "idle",
      queue: result.queue,
      sessionQueuePersistenceService: this.host.sessionQueuePersistenceService,
      toolResultMediaStore: this.host.toolResultMediaStore,
      abortFn: result.abort,
      detachForServerReloadFn: result.detachForServerReload,
      isProcessAlive: result.isProcessAlive,
      shouldRetainIdleProcess: (sessionId) =>
        this.host.shouldRetainIdleProcess(sessionId),
      initialProviderRuntimeStatus: resumeSessionId
        ? this.host.terminalStatuses.get(resumeSessionId)
        : null,
      probeLivenessFn: result.probeLiveness,
      getProviderActivityFn: result.getProviderActivity,
      getProviderRetentionFn: result.getProviderRetention,
      getRuntimeUnviewedSinceFn: result.getRuntimeUnviewedSince,
      setRuntimeViewerPresenceFn: result.setRuntimeViewerPresence,
      refreshPromptCacheFn: result.refreshPromptCache,
      onPromptCacheRefreshed: (id) =>
        this.host.sessionInput?.cacheRefreshed?.(id),
      isAutomationPaused: () =>
        this.host.isAutomationPausedUntilUserTurn(
          resumeSessionId ?? plan.sessionId,
        ),
      pid: () => {
        const p = result.pid;
        return typeof p === "function" ? p() : p;
      },
      setMaxThinkingTokensFn: result.setMaxThinkingTokens,
      publishAgentSelfSelectionFn: result.publishAgentSelfSelection,
      publishAgentSessionViewsFn: result.publishAgentSessionViews,
      setEffortFn: result.setEffort,
      effortUpdatesActiveTurn: result.effortUpdatesActiveTurn,
      setServiceTierFn: result.setServiceTier,
      mcpAppRequestFn: result.mcpAppRequest,
      interruptFn: result.interrupt,
      steerFn: result.steer,
      steerUsesMessageQueue: result.steerUsesMessageQueue,
      supportedModelsFn: result.supportedModels,
      getContextBreakdownFn: result.getContextBreakdown,
      supportedCommandsFn: result.supportedCommands,
      prepareInputFn: (sessionId, message, commands) =>
        this.host.sessionInput?.prepareInput(
          sessionId,
          projectId,
          message,
          commands,
          apiReach,
        ) ?? message,
      noteSettledFn: (sessionId, note, read) =>
        this.host.sessionInput?.noteSettled(sessionId, note, read),
      onCommandsObserved: (sessionId, commands) =>
        this.host.sessionMetadataService?.observeCommandInventory(
          sessionId,
          commands,
        ) ?? Promise.resolve(),
      setModelFn: result.setModel,
      runProviderCommandFn: result.runProviderCommand,
      providerInitializesOnFirstMessage:
        plan.provider.initializesOnFirstMessage === true,
      appendConversationContextFn: result.appendConversationContext,
      initializedSessionId: result.initializedSessionId,
      initialSteering: result.initialSteering,
      publishAgentctlSessionIdFn: result.publishAgentctlSessionId,
      permissionMode: plan.effectiveMode,
      provider: plan.provider.name,
      model: modelSettings?.model,
      requestedModel: modelSettings?.requestedModel,
      gatewayServiceId: result.gatewayServiceId,
      compactAtContextPercent: modelSettings?.compactAtContextPercent,
      compactAtContextWindow: modelSettings?.compactAtContextWindow,
      forceYaOrchestratedCompaction:
        modelSettings?.forceYaOrchestratedCompaction,
      compactAtContextTokenLimit: plan.compactAtContextTokenLimit,
      launchCompactPercentOverride: plan.launchCompactPercentOverride,
      serviceTier: modelSettings?.serviceTier,
      thinking: modelSettings?.thinking,
      effort: modelSettings?.effort,
      permissions: modelSettings?.permissions,
      recapMode: modelSettings?.recapMode,
      recapAfterSeconds: modelSettings?.recapAfterSeconds,
      promptSuggestionMode: plan.promptSuggestionMode,
      helperSideModel: modelSettings?.helperSideModel,
      sandboxEnforcement: sessionSandbox?.enforcement,
      sandboxStateKey: sessionSandbox?.stateKey,
      sandboxProjectPath: sessionSandbox?.projectPath,
    };
  }

  /** How far this session's own API access reaches, read at each input. */
  private agentApiReach(
    plan: ProviderLaunchPlan,
    result: AgentSession,
    api: LaunchApiAccess,
  ): () => AgentApiReach {
    return () => {
      const access = this.host.getAgentApiAccess?.();
      if (plan.sandboxed) return "sandboxed";
      if (!access) return "off";
      if (
        !result.revokeAgentApiAccess ||
        api.agentApiEpoch !== this.host.agentAccess.agentApiEpoch ||
        // Retiring a peer grant retires the whole lease it was part of.
        (result.revokePeerAgentApiAccess &&
          api.peerApiEpoch !== this.host.agentAccess.peerApiEpoch)
      )
        return plan.provider.name === "codex" &&
          plan.effectiveMode !== "bypassPermissions"
          ? "permission-mode"
          : "launched-before";
      // The launch fixed what this session's credential allows.
      // This server's settings say it only where it launched the
      // session, or an older server's worker does not know.
      return access.management &&
        (result.agentApiManagement ?? api.agentApi.agentApi?.management)
        ? "commands"
        : "read-only";
    };
  }

  /** Deliver the first input and settle identity, then register the process. */
  private async completeStartup(
    process: Process,
    plan: ProviderLaunchPlan,
  ): Promise<void> {
    const { message, resumeSessionId } = plan;
    await consumePendingRewind(
      this.host,
      process,
      resumeSessionId,
      plan.truncation,
    );

    const queueBeforeProviderSettlement =
      !resumeSessionId && plan.requireProviderSessionId;
    if (queueBeforeProviderSettlement && message) {
      await this.queueInitialProcessMessage(
        process,
        message,
        Boolean(plan.managedLaunch),
      );
    }

    // Public identity is final; wait for native identity only when needed
    // (empty preparation exposes its incumbent without a first turn).
    if (queueBeforeProviderSettlement)
      await this.settleProviderSessionId(process);
    if (plan.sessionSandbox)
      await persistProcessSandboxOrAbort(
        this.host.sessionMetadataService,
        process,
      );

    if (!queueBeforeProviderSettlement && message) {
      await this.queueInitialProcessMessage(
        process,
        message,
        Boolean(plan.managedLaunch),
      );
    }

    await this.host.activation.persistSuccessfulSessionBoundaryOrAbort(process);
    // Plan 185: an account switch while this started retired its token.
    const switched = this.host.agentAuthRouter?.switchedAway(plan.routerLaunch);
    if (switched) {
      await process.terminateAndWait("router account switched");
      throw switched;
    }
    this.host.registerProcess(process, !resumeSessionId);
  }

  /** Stop whatever a failed launch started and release its router pin. */
  private async abandonStartup(
    plan: ProviderLaunchPlan,
    process: Process | null,
    startedProviderAbort: AgentSession["abort"] | undefined,
  ): Promise<void> {
    if (plan.managedIdentity) {
      if (process) {
        const needsOwnership =
          !process.isTerminated || process.hasUnverifiedProviderOwnership;
        const stopped = process.terminateAndWait(
          "managed startup boundary failed",
        );
        if (needsOwnership && !this.host.processes.has(process.id)) {
          // Failed startup can precede ordinary registration. Keep its real
          // owner visible until teardown verifies; never invent a process.
          this.host.registerProcess(process, false);
        }
        await stopped;
      } else await startedProviderAbort?.();
    }
    if (plan.routerLaunch && !plan.resumeSessionId) {
      // The connector retains pending cancellation durably if AAR is offline.
      await this.host.agentAuthRouter?.cancel(plan.sessionId).catch(() => {});
    }
  }

  /** Compatibility adapter for message-less activation; one provider start engine. */
  createProviderSession(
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
  async providerResumeAddress(
    sessionId: string | undefined,
    projectPath: string,
    provider: AgentProvider,
  ) {
    if (!sessionId || !isYaSessionId(sessionId)) return undefined;
    const identities = this.host.sessionMetadataService?.identities;
    const stored = identities?.resolveYa(sessionId);
    if (!stored) return undefined;
    assertProviderSupported(stored.provider);
    if (!stored.native) throw new Error("Session has no native continuation");
    const savedCreation =
      this.host.sessionMetadataService?.creations?.getForSession(sessionId);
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
    const source = await this.host.resolveNativeSessionSource?.(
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
      this.host.sessionMetadataService?.creations?.getForSession(sessionId);
    const assertAdmission = () => {
      if (!creation) return;
      const current = this.host.sessionMetadataService!.creations.assertCurrent(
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

  private readRestoredGoal(
    resumeSessionId: string | undefined,
  ): ClaudeGoalSnapshot | null {
    if (!resumeSessionId) return null;
    const goal = readGoalDetails(
      this.host.sessionMetadataService?.getGoalCommand(resumeSessionId),
    );
    if (goal?.goalStatus !== "paused" || !goal.goalObjective) return null;
    return { objective: goal.goalObjective, status: "paused" };
  }

  async settleProviderSessionId(
    process: Process,
    expectedPublicSessionId?: string,
  ): Promise<void> {
    try {
      const providerSessionId = await process.waitForProviderSessionId();
      const expectedNativeSessionId =
        expectedPublicSessionId && isYaSessionId(expectedPublicSessionId)
          ? (this.host.sessionMetadataService?.identities?.resolveYa(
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
              this.host.sessionMetadataService,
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
        sessionMetadataService: this.host.sessionMetadataService,
        process,
        sessionId: resumeSessionId,
        message,
        allowNonIdleStart: true,
      });
      return process;
    } catch (error) {
      await process.abort();
      this.host.unregisterProcess(process);
      throw error;
    }
  }

  /** Starts a provider after the caller has checked worker capacity. */
  async startSessionInternal(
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
      ? await this.host.activation.resolveColdLaunchSettings(
          projectId,
          resumeSessionId,
          permissionMode,
          modelSettings,
        )
      : { permissionMode, modelSettings };
    assertProviderSupported(resolved.modelSettings?.providerName);
    const provider = this.host.resolveProvider(resolved.modelSettings);
    if (!provider) throw new Error("Requested provider is not available");

    const managed = resumeSessionId
      ? await this.host.hostedSavedLaunch(resumeSessionId)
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
}
