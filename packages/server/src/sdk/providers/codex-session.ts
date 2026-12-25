/**
 * A live Codex session: the session loop (connect, message loop, teardown),
 * the state it shares with the `AgentSession` controls, the client latch,
 * and the controls themselves. Starting each user turn lives in
 * `codex-turn-start.ts`.
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  type ConversationContextTurn,
  type EffortLevel,
  hasInvocationCandidate,
  type McpAppProviderRequest,
  type ModelInfo,
  routerModelSupportsThinking,
  type SlashCommand,
} from "@yep-anywhere/shared";
import type { ProviderInstallationLease } from "../../services/ProviderInstallationCoordinator.js";
import { withSessionSandboxAgentContext } from "../../session-sandbox-agent-context.js";
import { MessageQueue } from "../messageQueue.js";
import type {
  ProviderActivitySnapshot,
  ProviderCommandResult,
  ProviderLivenessProbeResult,
  SDKMessage,
  UserMessage,
} from "../types.js";
import {
  type AgentctlSessionEnvBridge,
  createLaunchAgentctlSessionEnvBridge,
} from "./agentctl-session-env.js";
import { CodexAppServerClient } from "./codex-app-server-client.js";
import { prepareCodexBootHome } from "./codex-boot-home.js";
import { handleServerRequestApproval } from "./codex-approvals.js";
import {
  type CodexFailureTrace,
  formatCodexFailureTrace,
  snapshotCodexFailureTrace,
} from "./codex-failure-trace.js";
import { withCodexTimestamp } from "./codex-item-conversion.js";
import type { JsonRpcNotification } from "./codex-json-rpc.js";
import {
  type TokenUsageSnapshot,
  createLiveEventState,
} from "./codex-live-event-conversion.js";
import { log } from "./codex-log.js";
import {
  configureCodexLaunchInstructions,
  injectResumedCodexLaunchInstructions,
} from "./codex-launch-instructions.js";
import { asCodexTurnCompletedNotification } from "./codex-notification-guards.js";
import type {
  ListMcpServerStatusParams,
  ListMcpServerStatusResponse,
  McpResourceReadParams,
  McpResourceReadResponse,
  McpServerToolCallParams,
  McpServerToolCallResponse,
  ThreadCompactStartParams,
  ThreadCompactStartResponse,
  ThreadGoalGetParams,
  ThreadGoalGetResponse,
  ThreadGoalSetResponse,
  ThreadReadParams,
  ThreadReadResponse,
  ThreadResumeResponse,
  ThreadStartParams,
  ThreadStartResponse,
  TurnInterruptParams,
  TurnInterruptResponse,
  TurnSettingsUpdateParams,
  TurnSettingsUpdateResponse,
  TurnSteerParams,
  TurnSteerResponse,
} from "./codex-protocol/index.js";
import type { CodexProviderHost } from "./codex-provider-host.js";
import { CodexProviderWorkTracker } from "./codex-provider-work.js";
import {
  type CodexThreadResumeParamsForRequest,
  createThreadResumeParams,
  createThreadStartParams,
  mapEffortToReasoningEffort,
} from "./codex-session-config.js";
import {
  runCodexAccountCommand,
  runCodexGoalCommand,
  startCodexCompaction,
} from "./codex-session-commands.js";
import {
  type CodexSessionSkillInventory,
  type CodexTurnRuntimeState,
  withCodexTimeout,
} from "./codex-session-state.js";
import {
  createCodexSlashCommands,
  createCodexUserInputs,
} from "./codex-skill-inputs.js";
import {
  CODEX_POLICY_OVERRIDES,
  mapPermissionModeToThreadPolicy,
  normalizePermissionMode,
} from "./codex-thread-params.js";
import {
  type CodexOverloadRetryWait,
  CodexNotificationReader,
  consumeCodexTurn,
  logRawCodexNotification,
  prepareCodexOverloadRetry,
  shouldSuppressLiveDeltaNotification,
} from "./codex-turn-consumer.js";
import {
  type CodexPromptState,
  type CodexTurnStartContext,
  type CodexTurnStartHost,
  extractTextFromMessage,
  startCodexUserTurn,
} from "./codex-turn-start.js";
import {
  codexRouterArguments,
  codexRouterEnvironment,
} from "./router-transport.js";
import { startSteerDeadline } from "./steer-timeout.js";
import {
  type AgentSession,
  agentApiEnvironmentFor,
  agentServerEnvironmentFor,
  inactiveProviderSessionOptionsResult,
  type StartSessionOptions,
} from "./types.js";

/**
 * Provider services a session uses. The provider builds these as arrow
 * functions that call its own methods when invoked, so a setter or a test
 * spy applied after construction still takes effect.
 */
export interface CodexSessionHost
  extends Omit<CodexProviderHost, "name">,
    CodexTurnStartHost {
  /** Overload retry timer (a test hook). */
  overloadRetryWait: CodexOverloadRetryWait;
  steerTimeoutMs(): number;
}

/** How long provider-work observation waits for an app-server answer. */
const PROVIDER_WORK_TIMEOUT_MS = 5_000;

/** What the session loop's steps share about its app-server connection. */
interface CodexSessionConnection {
  readonly appServer: CodexAppServerClient;
  readonly agentctlSessionEnvBridge: AgentctlSessionEnvBridge;
  readonly steering: CodexSteering;
  /** The resume id until the thread starts, then the thread id. */
  sessionId: string;
  readonly failureTrace: CodexFailureTrace;
}

export interface CodexSessionInit {
  host: CodexSessionHost;
  options: StartSessionOptions;
  /** Steering mode as configured when the session starts. */
  steeringMode: import("@yep-anywhere/shared").SteeringMode | undefined;
  /** MCP App hosting as configured when the session starts. */
  mcpAppViews: boolean;
  /** Held until the session ends or is aborted. */
  installationLease: ProviderInstallationLease;
}

export class CodexSession {
  readonly options: StartSessionOptions;
  readonly runtimeState: CodexTurnRuntimeState;
  readonly queue: MessageQueue;
  /** Resolves with the client once the thread is ready, or null if the session ends first. */
  readonly initialActiveClient: Promise<CodexAppServerClient | null>;
  private readonly host: CodexSessionHost;
  private readonly installationLease: ProviderInstallationLease;
  private readonly abortController: AbortController;
  private readonly providerWork: CodexProviderWorkTracker;
  private readonly iterator: AsyncIterableIterator<SDKMessage>;
  /**
   * The spawned app-server, published before it connects: abort closes it,
   * and liveness, pid and provider work read it.
   */
  private appServer: CodexAppServerClient | null = null;
  /**
   * The client for requests, published once `initialize` and the thread
   * start or resume have completed. Codex refuses requests before
   * `initialize`, so no control sends through the app-server earlier.
   */
  private client: CodexAppServerClient | null = null;
  private goalCommandTail: Promise<void> = Promise.resolve();
  private resolveInitialActiveClient:
    | ((client: CodexAppServerClient | null) => void)
    | null = null;
  private agentctlSessionEnvBridge: AgentctlSessionEnvBridge | null = null;
  private readonly skillInventory: CodexSessionSkillInventory = {
    skills: [],
    stale: true,
  };

  constructor({
    host,
    options,
    steeringMode,
    mcpAppViews,
    installationLease,
  }: CodexSessionInit) {
    this.host = host;
    this.options = options;
    this.installationLease = installationLease;
    this.queue = new MessageQueue();
    this.abortController = new AbortController();
    this.runtimeState = {
      steeringMode,
      ...(options.routerLaunch
        ? { cyberAccessAccountKey: `aar:${options.routerLaunch.accountId}` }
        : {}),
      threadId: options.resumeSessionId ?? "",
      resolvedModel: options.model ?? "default",
      turnModelOverride: options.model ?? null,
      activeTurnId: null,
      pendingTurnStart: null,
      activePermissionMode: normalizePermissionMode(options.permissionMode),
      turnEffortOverride: options.effort,
      serviceTier: options.serviceTier || undefined,
      workspaceWriteSandboxPolicy: null,
      activeToolCallIds: new Set(),
      backgroundToolCallIds: new Set(),
      mcpAppViews,
      mcpAppModelContext: new Map(),
    };

    // Push initial message if provided
    if (options.initialMessage) {
      this.queue.push(options.initialMessage);
    }

    this.providerWork = new CodexProviderWorkTracker(
      () => this.options.onProviderRetentionChange?.(),
      async (method, params) =>
        await this.client?.request(method, params, PROVIDER_WORK_TIMEOUT_MS),
    );
    this.initialActiveClient = new Promise<CodexAppServerClient | null>(
      (resolve) => {
        this.resolveInitialActiveClient = resolve;
      },
    );
    this.iterator = this.releaseAfter(this.run());
  }

  /** The client for requests: null until the thread is ready. */
  get activeClient(): CodexAppServerClient | null {
    return this.client;
  }

  /** The `AgentSession` the provider returns for this session. */
  toAgentSession(): AgentSession {
    const currentPid = () => this.appServer?.pid;
    return {
      iterator: this.iterator,
      queue: this.queue,
      abort: () => this.abort(),
      isProcessAlive: () => this.isProcessAlive(),
      getProviderRetention: () => this.providerWork.getSnapshot(),
      getProviderActivity: () => this.getProviderActivity(),
      get pid() {
        return currentPid();
      },
      probeLiveness: () => this.probeLiveness(),
      publishAgentctlSessionId: (sessionId, browserDebugEnvironment) =>
        this.publishAgentctlSessionId(sessionId, browserDebugEnvironment),
      setEffort: (effort) => this.setEffort(effort),
      supportedModels: () => this.supportedModels(),
      effortUpdatesActiveTurn: true,
      setServiceTier: (serviceTier) => this.setServiceTier(serviceTier),
      setModel: (model) => this.setModel(model),
      setSessionOptions: async (requested) =>
        inactiveProviderSessionOptionsResult(
          requested,
          "Codex app-server exposes explicit thread names but no automatic title, recap, progress-summary, or prompt-suggestion generator",
        ),
      supportedCommands: () => this.supportedCommands(),
      appendConversationContext: (turns) =>
        this.appendConversationContext(turns),
      ...(this.runtimeState.mcpAppViews
        ? {
            mcpAppRequest: (request: McpAppProviderRequest) =>
              this.mcpAppRequest(request),
          }
        : {}),
      steer: (message) => this.steer(message),
      interrupt: (source) => this.interrupt(source),
      runProviderCommand: (command, argument) =>
        this.runProviderCommand(command, argument),
    };
  }

  private settleInitialActiveClient(client: CodexAppServerClient | null): void {
    this.resolveInitialActiveClient?.(client);
    this.resolveInitialActiveClient = null;
  }

  /**
   * Adopt the app-server the session loop spawned. A replacement takes over
   * provider-work observation from the previous one, and requests wait
   * until its thread is ready.
   */
  private publishAppServer(appServer: CodexAppServerClient): void {
    if (appServer !== this.appServer) {
      this.appServer?.setNotificationObserver(null);
      this.providerWork.reset();
      appServer.setNotificationObserver((notification) =>
        this.providerWork.observe(notification, this.runtimeState.threadId),
      );
      this.client = null;
    }
    this.appServer = appServer;
  }

  /** Open the app-server to requests and release commands waiting for it. */
  private markThreadReady(): void {
    this.client = this.appServer;
    this.settleInitialActiveClient(this.client);
  }

  /**
   * The session loop: spawn the app-server, connect, run queued messages as
   * turns, then tear down. Teardown closes the app-server, cleans up the
   * agentctl bridge, and yields the final `result`.
   */
  private async *run(): AsyncIterableIterator<SDKMessage> {
    const { options, runtimeState } = this;
    const signal = this.abortController.signal;
    const codexCommand = await this.host.resolveCodexCommand();
    if (signal.aborted) return;
    const {
      bridge: agentctlSessionEnvBridge,
      // Spawns must use this runtime: it also mounts the bridge directory.
      sessionSandbox,
    } = createLaunchAgentctlSessionEnvBridge({
      initialSessionId: options.publicSessionId ?? options.resumeSessionId,
      getSessionEnv: options.getSessionChildEnv,
      sessionSandbox: options.sessionSandbox,
    });
    this.agentctlSessionEnvBridge = agentctlSessionEnvBridge;
    const codexEnv = agentctlSessionEnvBridge.extendEnv({
      ...this.host.getCodexEnv(),
      ...options.agentEnvironment,
      // Never minted for a sandboxed launch; refuse here too.
      ...agentServerEnvironmentFor(options),
      ...agentApiEnvironmentFor(options),
    });
    if (options.bootInstructions)
      codexEnv.CODEX_HOME = await prepareCodexBootHome(
        options.bootInstructions,
        codexEnv.CODEX_HOME,
      );
    const publicSessionId = options.publicSessionId ?? options.resumeSessionId;
    if (publicSessionId) {
      // The bridge only reaches bash tool shells that source BASH_ENV, which
      // codex's sandbox may strip. For resume the id is known at spawn, so set
      // it directly in the app-server env too; every shell codex launches
      // inherits it regardless of BASH_ENV. New sessions (id unknown until
      // thread/start) stay on the bridge alone.
      codexEnv.AGENTCTL_SESSION_ID = publicSessionId;
      Object.assign(codexEnv, options.getSessionChildEnv?.(publicSessionId));
    }
    const steering = await resolveCodexSteering(
      codexEnv,
      runtimeState.steeringMode,
    );
    const appServer = new CodexAppServerClient(
      codexCommand,
      options.cwd,
      options.routerLaunch
        ? codexRouterEnvironment(codexEnv, options.routerLaunch)
        : codexEnv,
      (notification) =>
        shouldSuppressLiveDeltaNotification(notification, options),
      sessionSandbox,
      [
        ...(options.routerLaunch
          ? codexRouterArguments(options.routerLaunch)
          : []),
        ...(this.host.appServerArgs ?? []),
        ...steering.args,
      ],
      this.host.appServerSecrets,
    );
    this.publishAppServer(appServer);

    const connection: CodexSessionConnection = {
      appServer,
      agentctlSessionEnvBridge,
      steering,
      sessionId: options.resumeSessionId ?? "",
      failureTrace: {
        sessionId: options.resumeSessionId || undefined,
        activeTurnId: null,
        recentNotifications: [],
      },
    };

    appServer.setServerRequestHandler(async (request) => {
      return await handleServerRequestApproval(
        request,
        options,
        signal,
        runtimeState.activePermissionMode,
      );
    });

    try {
      if (signal.aborted) return;
      const threadResult = yield* this.connect(connection);
      yield* this.runMessageLoop(connection, threadResult);
    } catch (error) {
      const codexFailureTrace = snapshotCodexFailureTrace(
        connection.failureTrace,
      );
      if (!signal.aborted) {
        log.error(
          { error, codexFailureTrace },
          "Error in codex app-server session",
        );
        yield {
          type: "error",
          // This catch exits the session loop and closes app-server below,
          // including a rejected thread/start while the RPC process is alive.
          uuid: `codex-error-${connection.sessionId || "unknown"}-process-exit`,
          codexWillRetry: false,
          codexErrorScope: "app_server_process",
          session_id: connection.sessionId,
          error: error instanceof Error ? error.message : String(error),
          codexFailureTrace,
          codexFailureSummary: formatCodexFailureTrace(codexFailureTrace),
        } as SDKMessage;
      }
    } finally {
      runtimeState.activeTurnId = null;
      try {
        await appServer.close();
      } finally {
        agentctlSessionEnvBridge.cleanup();
        this.agentctlSessionEnvBridge = null;
      }
    }

    yield {
      type: "result",
      session_id: connection.sessionId,
    } as SDKMessage;
  }

  /**
   * Initialize the app-server, load skills, start or resume the thread and
   * open the session to requests, then yield `init` and the config ack.
   */
  private async *connect(
    connection: CodexSessionConnection,
  ): AsyncGenerator<
    SDKMessage,
    ThreadStartResponse | ThreadResumeResponse,
    void
  > {
    const { options, runtimeState, skillInventory } = this;
    const { appServer, agentctlSessionEnvBridge, steering, failureTrace } =
      connection;
    await appServer.connect();

    const experimentalApiEnabled = await this.host.initializeAppServer(
      appServer,
      options.clientName,
      runtimeState.mcpAppViews,
    );
    runtimeState.experimentalApiEnabled = experimentalApiEnabled;
    appServer.notify("initialized");
    await this.host.refreshCodexSkills(
      appServer,
      options.cwd,
      skillInventory,
      false,
    );

    const initialPermissionMode = normalizePermissionMode(
      options.permissionMode,
    );
    const policy = mapPermissionModeToThreadPolicy(initialPermissionMode);

    if (options.nativeResumeSource && !experimentalApiEnabled)
      throw new Error(
        "Codex continuation requires native rollout path support",
      );
    const threadResumeParams = createThreadResumeParams(
      this.host.configSource,
      options,
      connection.sessionId,
      policy,
      experimentalApiEnabled,
    );
    const threadStartParams = createThreadStartParams(
      this.host.configSource,
      options,
      policy,
    );
    await configureCodexLaunchInstructions(
      appServer,
      options,
      threadStartParams,
      threadResumeParams,
    );
    const threadResult = await startOrResumeThread(
      appServer,
      options,
      threadStartParams,
      threadResumeParams,
    );
    options.onPermissionModeApplied?.(initialPermissionMode);

    if (
      options.nativeResumeSource &&
      threadResult.thread.id !== options.nativeResumeSource.native.id
    )
      throw new Error("Codex resumed a different native thread");
    const sessionId = threadResult.thread.id;
    await injectResumedCodexLaunchInstructions(appServer, options, sessionId);
    connection.sessionId = sessionId;
    agentctlSessionEnvBridge.publishSessionId(
      options.publicSessionId ?? sessionId,
    );
    runtimeState.threadId = sessionId;
    runtimeState.resolvedModel = threadResult.model;
    if ("collaborationMode" in threadResult)
      runtimeState.collaborationMode = threadResult.collaborationMode;
    if (threadResult.sandbox?.type === "workspaceWrite") {
      runtimeState.workspaceWriteSandboxPolicy = threadResult.sandbox;
    }
    // Codex refuses requests before initialize; controls wait for this.
    this.markThreadReady();
    failureTrace.sessionId = sessionId;
    log.info(
      {
        sessionId,
        permissionMode: initialPermissionMode,
        approvalPolicy: policy.approvalPolicy,
        sandbox: policy.sandbox,
        policyOverrides: {
          approvalPolicy: CODEX_POLICY_OVERRIDES.approvalPolicy,
          sandbox: CODEX_POLICY_OVERRIDES.sandbox,
        },
        model: options.model ?? null,
        ...(options.routerLaunch ? { modelProvider: "aar" } : {}),
      },
      "Started Codex app-server session thread",
    );

    // Emit init immediately with the real session ID.
    yield withCodexTimestamp({
      type: "system",
      subtype: "init",
      steering: steering.state,
      session_id: sessionId,
      cwd: options.cwd,
      slash_command_inventory: createCodexSlashCommands(
        skillInventory.skills,
        skillInventory.stale ? "stale" : "current",
      ),
    } as SDKMessage);

    const requestedReasoningEffort = mapEffortToReasoningEffort(
      this.host.configSource,
      options.effort,
      options.thinking,
      options.model,
      options.routerLaunch?.models,
    );
    const sessionConfigAck = createSessionConfigAckMessage(
      sessionId,
      threadResult.model,
      options.model,
      threadResult.reasoningEffort,
      requestedReasoningEffort,
    );
    if (sessionConfigAck) {
      yield withCodexTimestamp(sessionConfigAck);
    }
    return threadResult;
  }

  /**
   * Run queued messages as turns, and consume turns Codex starts on its own,
   * such as a compaction, until the session is aborted or the queue ends.
   */
  private async *runMessageLoop(
    connection: CodexSessionConnection,
    threadResult: ThreadStartResponse | ThreadResumeResponse,
  ): AsyncGenerator<SDKMessage, void, void> {
    const { options, queue, runtimeState, skillInventory } = this;
    const signal = this.abortController.signal;
    const { appServer, failureTrace, sessionId } = connection;
    const usageByTurnId = new Map<string, TokenUsageSnapshot>();
    const logRawNotification = (notification: JsonRpcNotification): void => {
      logRawCodexNotification(sessionId || "unknown", notification);
    };
    const liveEventState = createLiveEventState();
    const observeCommands = async (
      notification: JsonRpcNotification,
    ): Promise<SDKMessage | null> => {
      if (notification.method === "skills/changed") {
        skillInventory.stale = true;
        await this.host.refreshCodexSkills(
          appServer,
          options.cwd,
          skillInventory,
          true,
        );
        return withCodexTimestamp({
          type: "system",
          subtype: "commands_changed",
          session_id: sessionId,
          slash_command_inventory: createCodexSlashCommands(
            skillInventory.skills,
            skillInventory.stale ? "stale" : "current",
            runtimeState.goalObjective,
            runtimeState.goalStatus,
          ),
        } as SDKMessage);
      }
      const params = notification.params as
        | {
            threadId?: string;
            goal?: ThreadGoalSetResponse["goal"];
          }
        | undefined;
      if (
        params?.threadId !== sessionId ||
        (notification.method !== "thread/goal/updated" &&
          notification.method !== "thread/goal/cleared")
      )
        return null;
      const objective =
        notification.method === "thread/goal/cleared"
          ? null
          : params.goal?.objective;
      if (objective !== null && typeof objective !== "string") return null;
      const goalStatus =
        notification.method === "thread/goal/cleared"
          ? null
          : params.goal?.status;
      if (
        objective === runtimeState.goalObjective &&
        goalStatus === runtimeState.goalStatus
      )
        return null;
      runtimeState.goalObjective = objective;
      runtimeState.goalStatus = goalStatus;
      return withCodexTimestamp({
        type: "system",
        subtype: "commands_changed",
        session_id: sessionId,
        slash_command_inventory: createCodexSlashCommands(
          skillInventory.skills,
          skillInventory.stale ? "stale" : "current",
          objective,
          goalStatus,
        ),
      } as SDKMessage);
    };
    const reader = new CodexNotificationReader(appServer, signal);
    const turnContext: CodexTurnStartContext = {
      appServer,
      reader,
      options,
      signal,
      sessionId,
      runtimeState,
      failureTrace,
      usageByTurnId,
      liveEventState,
      observeCommands,
      logRawNotification,
      overloadRetryWait: this.host.overloadRetryWait,
      host: this.host,
      skillInventory,
      threadReasoningEffort: threadResult.reasoningEffort,
    };

    const messageGen = queue[Symbol.asyncIterator]();
    const stopMessageWait = () => {
      void messageGen.return?.();
    };
    signal.addEventListener("abort", stopMessageWait, { once: true });
    const prompt: CodexPromptState = {
      isFirstMessage: !options.resumeSessionId,
      globalContext: withSessionSandboxAgentContext(
        options.sessionSandbox?.instructions?.startFromDefault === false
          ? undefined
          : options.globalInstructions,
        options.sessionSandbox,
      ),
    };

    try {
      while (!signal.aborted) {
        let releaseQueueListener = () => {};
        const inputReady = new Promise<"input">((resolve) => {
          releaseQueueListener = queue.subscribeDepth((depth) => {
            if (depth > 0) resolve("input");
          });
        });
        let next: "input" | JsonRpcNotification;
        try {
          next = await Promise.race([reader.peek(), inputReady]);
          if (
            next === "input" &&
            runtimeState.pendingCompaction &&
            (await runtimeState.pendingCompaction.requestAccepted)
          ) {
            next = await reader.peek();
          }
        } finally {
          releaseQueueListener();
        }
        if (next !== "input") {
          reader.takePeeked();
          logRawNotification(next);
          const goalCommands = await observeCommands(next);
          if (goalCommands) yield goalCommands;
          if (next.method === "turn/started") {
            const params = asCodexTurnCompletedNotification(next.params);
            if (params?.threadId === sessionId) {
              // A turn YA did not start requested no cyber access program,
              // so only an overload can come back as retryable here.
              const { retryableError } = yield* consumeCodexTurn(
                turnContext,
                params.turn,
                0,
              );
              const overloadError = retryableError?.message;
              if (overloadError) {
                const compaction = runtimeState.pendingCompaction;
                if (compaction) {
                  const retryReady = yield* prepareCodexOverloadRetry(
                    turnContext,
                    overloadError,
                    ++compaction.retryAttempt,
                  );
                  if (retryReady) {
                    await appServer.request<ThreadCompactStartResponse>(
                      "thread/compact/start",
                      {
                        threadId: sessionId,
                      } satisfies ThreadCompactStartParams,
                    );
                    continue;
                  }
                  runtimeState.pendingCompaction = undefined;
                } else {
                  yield overloadError;
                }
                yield { type: "result", session_id: sessionId } as SDKMessage;
              }
            }
          } else if (appServer.isClosed) {
            throw new Error("Codex app-server closed while awaiting work");
          }
          continue;
        }
        const queued = await messageGen.next();
        if (queued.done) break;
        const message = queued.value;
        if (signal.aborted) {
          break;
        }
        yield* startCodexUserTurn(turnContext, message, prompt);
      }
    } finally {
      signal.removeEventListener("abort", stopMessageWait);
      await messageGen.return?.();
    }
  }

  private async *releaseAfter(
    sessionIterator: AsyncIterableIterator<SDKMessage>,
  ): AsyncIterableIterator<SDKMessage> {
    try {
      yield* sessionIterator;
    } finally {
      this.providerWork.close();
      this.settleInitialActiveClient(null);
      await this.installationLease.release();
    }
  }

  private async updateActiveTurnSettings(
    settings: Pick<TurnSettingsUpdateParams, "model" | "effort">,
  ): Promise<void> {
    const client = this.client;
    let turnId = this.runtimeState.activeTurnId;
    if (!turnId && this.runtimeState.pendingTurnStart !== null) {
      turnId = await this.runtimeState.pendingTurnStart;
    }
    const threadId = this.runtimeState.threadId;
    if (!client || !threadId || !turnId) return;

    const response = await client.request<TurnSettingsUpdateResponse>(
      "turn/settings/update",
      {
        threadId,
        turnId,
        ...settings,
      } satisfies TurnSettingsUpdateParams,
    );
    if (response.status === "targetUnavailable") {
      log.debug(
        { threadId, turnId, settings },
        "Codex active turn ended before its settings update; retaining the selection for the next turn",
      );
    }
  }

  async abort(): Promise<void> {
    this.settleInitialActiveClient(null);
    if (
      this.client &&
      this.runtimeState.threadId &&
      this.runtimeState.activeTurnId
    ) {
      await withCodexTimeout(
        this.client.request<TurnInterruptResponse>("turn/interrupt", {
          threadId: this.runtimeState.threadId,
          turnId: this.runtimeState.activeTurnId,
        } satisfies TurnInterruptParams),
        750,
        "Codex turn interrupt during shutdown",
      ).catch((error) => {
        log.debug(
          { error, sessionId: this.runtimeState.threadId },
          "Codex turn interrupt did not complete before shutdown",
        );
      });
    }
    this.abortController.abort();
    await this.appServer?.close();
    await this.installationLease.release();
  }

  isProcessAlive(): boolean {
    return this.appServer?.isAlive() ?? false;
  }

  getProviderActivity(): ProviderActivitySnapshot {
    return (
      this.appServer?.getProviderActivity() ?? {
        lastRawProviderEventAt: null,
        lastRawProviderEventSource: null,
      }
    );
  }

  async probeLiveness(): Promise<ProviderLivenessProbeResult> {
    const activeClient = this.client;
    const checkedAt = new Date();
    const source = "codex:thread/read";

    if (!this.appServer?.isAlive()) {
      return {
        status: "unavailable",
        source,
        checkedAt,
        detail: "Codex app-server is not alive",
      };
    }
    if (!this.runtimeState.threadId) {
      return {
        status: "unavailable",
        source,
        checkedAt,
        detail: "No Codex thread id is available",
      };
    }
    if (!activeClient) {
      return {
        status: "unavailable",
        source,
        checkedAt,
        detail: "Codex thread is not ready yet",
      };
    }

    try {
      const response = await activeClient.request<ThreadReadResponse>(
        "thread/read",
        {
          threadId: this.runtimeState.threadId,
          includeTurns: false,
        } satisfies ThreadReadParams,
      );
      const status =
        response.thread?.status && typeof response.thread.status === "object"
          ? (response.thread.status as {
              type?: string;
              activeFlags?: unknown;
            })
          : null;
      const statusType = status?.type;
      const activeFlags = Array.isArray(status?.activeFlags)
        ? status.activeFlags.filter(
            (flag): flag is string => typeof flag === "string",
          )
        : [];
      const mappedStatus = mapCodexThreadStatusToLiveness(
        statusType,
        activeFlags,
      );

      if (mappedStatus === "idle" && this.runtimeState.activeTurnId) {
        activeClient.injectNotification({
          method: "turn/completed",
          params: {
            threadId: this.runtimeState.threadId,
            turn: {
              id: this.runtimeState.activeTurnId,
              items: [],
              status: "completed",
              error: null,
              startedAt: null,
              completedAt: null,
              durationMs: null,
            },
          },
        });
      }

      return {
        status: mappedStatus,
        source,
        checkedAt,
        detail: formatCodexThreadStatusProbeDetail(statusType, activeFlags),
      };
    } catch (error) {
      return {
        status: "error",
        source,
        checkedAt,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  publishAgentctlSessionId(
    sessionId: string,
    browserDebugEnvironment?: Record<string, string>,
  ): void {
    this.agentctlSessionEnvBridge?.publishSessionId(
      sessionId,
      browserDebugEnvironment,
    );
  }

  async setEffort(effort?: EffortLevel): Promise<void> {
    if (effort === "max" && !this.options.routerLaunch)
      await this.host.getAvailableModels();
    if (this.runtimeState.activeTurnHasEffortOverride) {
      this.runtimeState.turnEffortOverride = effort ?? null;
      const model = (
        this.options.routerLaunch
          ? (this.options.routerLaunch.models ?? [])
          : await this.host.getAvailableModels()
      ).find((candidate) => candidate.id === this.runtimeState.resolvedModel);
      await this.client?.request("thread/settings/update", {
        threadId: this.runtimeState.threadId,
        effort:
          mapEffortToReasoningEffort(
            this.host.configSource,
            effort,
            this.options.thinking,
            this.runtimeState.resolvedModel,
            this.options.routerLaunch?.models,
          ) ?? model?.defaultReasoningEffort,
      });
      return;
    }
    if (effort !== undefined) {
      try {
        await this.updateActiveTurnSettings({
          effort: mapEffortToReasoningEffort(
            this.host.configSource,
            effort,
            this.options.thinking,
            this.runtimeState.turnModelOverride ??
              this.runtimeState.resolvedModel,
            this.options.routerLaunch?.models,
          ),
        });
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !("jsonRpcCode" in error) ||
          error.jsonRpcCode !== -32600
        ) {
          throw error;
        }
        // Live-turn restrictions do not reject the next turn's selection.
        log.info(
          {
            threadId: this.runtimeState.threadId,
            effort,
            reason: error.message,
          },
          "Codex refused live effort update; retaining selection for the next turn",
        );
      }
    }
    this.runtimeState.turnEffortOverride = effort ?? null;
  }

  async supportedModels(): Promise<ModelInfo[]> {
    return this.options.routerLaunch
      ? (this.options.routerLaunch.models ?? [])
      : this.host.getAvailableModels();
  }

  async setServiceTier(serviceTier?: string): Promise<void> {
    const next = serviceTier || null;
    // Thread settings apply from the next turn. Resume restores them only
    // from Codex 0.164.0, so later turn/start requests carry the
    // selection too.
    if (this.client && this.runtimeState.threadId) {
      await this.client.request("thread/settings/update", {
        threadId: this.runtimeState.threadId,
        serviceTier: next,
      });
    }
    this.runtimeState.serviceTier = next;
  }

  async setModel(model?: string): Promise<void> {
    if (
      this.options.routerLaunch?.models &&
      !routerModelSupportsThinking(
        this.options.routerLaunch.models.find((m) => m.id === model),
        this.runtimeState.turnEffortOverride
          ? `on:${this.runtimeState.turnEffortOverride}`
          : "auto",
      )
    )
      throw new Error("Model unavailable for the pinned account");
    if (model !== undefined) {
      const config = this.host.configSource;
      const effort = config.gatewayReasoningEffort?.(
        this.runtimeState.turnEffortOverride ?? undefined,
        this.options.thinking,
        model,
      );
      const clear = !!config.gatewayReasoningEffort && !effort;
      // A running turn cannot clear its effort. Switch both settings on the
      // next turn so the new model never receives the old model's effort.
      if (!clear) await this.updateActiveTurnSettings({ model, effort });
      this.runtimeState.clearGatewayEffort = clear;
    }
    this.runtimeState.turnModelOverride = model ?? null;
  }

  async supportedCommands(): Promise<SlashCommand[]> {
    if (this.client) {
      await this.host.refreshCodexSkills(
        this.client,
        this.options.cwd,
        this.skillInventory,
        this.skillInventory.stale,
      );
      if (this.runtimeState.threadId) {
        try {
          const { goal } = await this.client.request<ThreadGoalGetResponse>(
            "thread/goal/get",
            {
              threadId: this.runtimeState.threadId,
            } satisfies ThreadGoalGetParams,
          );
          this.runtimeState.goalObjective = goal?.objective ?? null;
          this.runtimeState.goalStatus = goal?.status ?? null;
        } catch (error) {
          log.debug({ error }, "Codex goal completion is unavailable");
        }
      }
    }
    return createCodexSlashCommands(
      this.skillInventory.skills,
      this.skillInventory.stale ? "stale" : "current",
      this.runtimeState.goalObjective,
      this.runtimeState.goalStatus,
    );
  }

  async appendConversationContext(
    turns: ConversationContextTurn[],
  ): Promise<boolean> {
    if (!this.client || !this.runtimeState.threadId) {
      throw new Error("Codex session is not ready for history insertion");
    }
    try {
      await this.client.request("thread/inject_items", {
        threadId: this.runtimeState.threadId,
        items: turns.map(({ role, text }) => ({
          type: "message",
          role,
          content: [
            {
              type: role === "assistant" ? "output_text" : "input_text",
              text,
            },
          ],
        })),
      });
      return true;
    } catch (error) {
      if (
        error instanceof Error &&
        "jsonRpcCode" in error &&
        error.jsonRpcCode === -32601
      ) {
        return false;
      }
      throw error;
    }
  }

  async mcpAppRequest(request: McpAppProviderRequest): Promise<unknown> {
    const threadId = this.runtimeState.threadId;
    if (!this.client || !threadId) {
      throw new Error("Codex session is not ready for MCP Apps");
    }
    switch (request.kind) {
      case "readResource":
        return this.client.request<McpResourceReadResponse>(
          "mcpServer/resource/read",
          {
            threadId,
            server: request.server,
            uri: request.uri,
            originCallId: request.originCallId ?? null,
          } satisfies McpResourceReadParams,
        );
      case "callTool":
        return this.client.request<McpServerToolCallResponse>(
          "mcpServer/tool/call",
          {
            threadId,
            server: request.server,
            tool: request.tool,
            arguments: (request.arguments ??
              {}) as McpServerToolCallParams["arguments"],
          } satisfies McpServerToolCallParams,
        );
      case "listTools": {
        const status = await this.client.request<ListMcpServerStatusResponse>(
          "mcpServerStatus/list",
          {
            threadId,
            serverName: request.server,
            detail: "toolsAndAuthOnly",
          } satisfies ListMcpServerStatusParams,
        );
        return (
          status.data.find((entry) => entry.name === request.server)?.tools ??
          {}
        );
      }
      case "updateModelContext":
        if (request.text === null) {
          this.runtimeState.mcpAppModelContext.delete(request.key);
        } else {
          this.runtimeState.mcpAppModelContext.set(request.key, {
            server: request.server,
            tool: request.tool,
            text: request.text,
          });
        }
        return true;
    }
  }

  async steer(message: UserMessage): Promise<boolean> {
    if (!this.client) return false;
    if (!this.runtimeState.threadId || !this.runtimeState.activeTurnId)
      return false;

    let userPrompt = extractTextFromMessage(message);
    if (!userPrompt) return true;

    try {
      const remainingMs = startSteerDeadline(
        this.host.steerTimeoutMs(),
        "Codex steer",
      );
      if (hasInvocationCandidate(userPrompt)) {
        // Failing here leaves the steer unsent, so queueing cannot repeat it.
        await this.host.refreshCodexSkills(
          this.client,
          this.options.cwd,
          this.skillInventory,
          true,
          remainingMs(),
        );
      }
      const prepared = createCodexUserInputs(
        userPrompt,
        this.skillInventory.skills,
        this.skillInventory.stale ? "stale" : "current",
      );
      userPrompt = prepared.text;
      let expectedTurnId = this.runtimeState.activeTurnId;
      let retriedAfterMismatch = false;
      let steerResult: TurnSteerResponse;
      while (true) {
        try {
          steerResult = await this.client.request<TurnSteerResponse>(
            "turn/steer",
            {
              threadId: this.runtimeState.threadId,
              clientUserMessageId: message.uuid ?? null,
              input: prepared.input,
              expectedTurnId,
            } satisfies TurnSteerParams,
            remainingMs(),
          );
          break;
        } catch (error) {
          const actualTurnId = getCodexActiveTurnMismatchId(error);
          if (actualTurnId && actualTurnId !== expectedTurnId) {
            this.runtimeState.activeTurnId = actualTurnId;
            if (!retriedAfterMismatch) {
              log.warn(
                {
                  threadId: this.runtimeState.threadId,
                  expectedTurnId,
                  actualTurnId,
                },
                "Resynchronized Codex turn id after steer mismatch",
              );
              expectedTurnId = actualTurnId;
              retriedAfterMismatch = true;
              continue;
            }
          }
          throw error;
        }
      }
      if (steerResult.turnId) {
        this.runtimeState.activeTurnId = steerResult.turnId;
      }
      return true;
    } catch (error) {
      log.warn(
        {
          threadId: this.runtimeState.threadId,
          turnId: this.runtimeState.activeTurnId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Codex turn/steer failed; caller should queue message instead",
      );
      return false;
    }
  }

  async interrupt(source = "ya"): Promise<boolean> {
    if (this.runtimeState.overloadRetryController) {
      this.runtimeState.overloadRetryController.abort();
      return true;
    }
    if (!this.client) return false;
    if (!this.runtimeState.threadId || !this.runtimeState.activeTurnId)
      return false;
    let turnId = this.runtimeState.activeTurnId;
    let retriedAfterMismatch = false;
    while (true) {
      const request = { turnId, source };
      this.runtimeState.interruptRequest ??= request;
      try {
        await this.client.request<TurnInterruptResponse>("turn/interrupt", {
          threadId: this.runtimeState.threadId,
          turnId,
        } satisfies TurnInterruptParams);
        break;
      } catch (error) {
        if (this.runtimeState.interruptRequest === request)
          this.runtimeState.interruptRequest = undefined;
        const actualTurnId = getCodexActiveTurnMismatchId(error);
        if (actualTurnId && actualTurnId !== turnId) {
          this.runtimeState.activeTurnId = actualTurnId;
          if (!retriedAfterMismatch) {
            log.warn(
              {
                threadId: this.runtimeState.threadId,
                expectedTurnId: turnId,
                actualTurnId,
              },
              "Resynchronized Codex turn id after interrupt mismatch",
            );
            turnId = actualTurnId;
            retriedAfterMismatch = true;
            continue;
          }
        }
        throw error;
      }
    }
    return true;
  }

  async runProviderCommand(
    command: string,
    argument?: string,
  ): Promise<ProviderCommandResult> {
    const name = command.trim().replace(/^\/+/, "").toLowerCase();
    if (name === "goal") {
      const operation = this.goalCommandTail.then(() =>
        runCodexGoalCommand(this, argument),
      );
      // Serialize clear-and-set transactions; callers still receive failures.
      this.goalCommandTail = operation.then(
        () => {},
        () => {},
      );
      return operation;
    }

    if (name === "status" || name === "usage") {
      return runCodexAccountCommand(this, name, argument);
    }

    if (name !== "compact") {
      return { handled: false };
    }
    // Codex compaction takes no instructions, so any trailing argument is
    // intentionally dropped here — there is no app-server surface for it.
    return startCodexCompaction(this);
  }
}

function getCodexActiveTurnMismatchId(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  const quotedPrefix = "expected active turn id `";
  const quotedSeparator = "` but found `";
  if (message.startsWith(quotedPrefix)) {
    const found = message.slice(quotedPrefix.length).split(quotedSeparator)[1];
    if (found?.endsWith("`")) return found.slice(0, -1) || null;
  }

  const plainPrefix = "expected active turn id ";
  const plainSeparator = " but found ";
  if (message.startsWith(plainPrefix)) {
    return message.slice(plainPrefix.length).split(plainSeparator)[1] || null;
  }
  return null;
}

function mapCodexThreadStatusToLiveness(
  statusType: string | undefined,
  activeFlags: string[],
): ProviderLivenessProbeResult["status"] {
  switch (statusType) {
    case "active":
      return activeFlags.includes("waitingOnApproval") ||
        activeFlags.includes("waitingOnUserInput")
        ? "waiting-input"
        : "active";
    case "idle":
      return "idle";
    case "notLoaded":
      return "not-loaded";
    case "systemError":
      return "system-error";
    default:
      return "error";
  }
}

function formatCodexThreadStatusProbeDetail(
  statusType: string | undefined,
  activeFlags: string[],
): string {
  if (!statusType) {
    return "thread.status:missing";
  }
  return activeFlags.length > 0
    ? `thread.status:${statusType} flags:${activeFlags.join(",")}`
    : `thread.status:${statusType}`;
}

/** The steering launch arguments and the state reported with `init`. */
interface CodexSteering {
  args: string[];
  state: import("@yep-anywhere/shared").ProviderSteeringState;
}

/**
 * Codex 0.164 enables `instant_interrupt` by default, which makes
 * `turn/steer` cancel the in-flight model response, including a tool call
 * still being generated, instead of landing after the current tool call.
 * YA's steer is the after-tool-call lane, so session launches disable the
 * flag unless the mode is `immediate` or the user's own Codex config names
 * it. `-c` rather than `--disable`: a CLI that lacks the feature rejects
 * `--disable` but ignores an unknown `features.*` key.
 */
async function resolveCodexSteering(
  env: NodeJS.ProcessEnv,
  mode?: import("@yep-anywhere/shared").SteeringMode,
): Promise<CodexSteering> {
  const configPath = join(
    env.CODEX_HOME ?? join(homedir(), ".codex"),
    "config.toml",
  );
  try {
    const config = await readFile(configPath, "utf8");
    if (/\binstant_interrupt\b/.test(config))
      return {
        args: [],
        state: { mode: "native-config", source: "native-config" },
      };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return {
    args: ["-c", `features.instant_interrupt=${mode === "immediate"}`],
    state: {
      mode: mode ?? "gentle",
      source: mode ? "ya-setting" : "ya-default",
    },
  };
}

async function startOrResumeThread(
  appServer: CodexAppServerClient,
  options: StartSessionOptions,
  threadStartParams: ThreadStartParams,
  threadResumeParams: CodexThreadResumeParamsForRequest,
): Promise<ThreadStartResponse | ThreadResumeResponse> {
  return options.resumeSessionId
    ? await appServer.request<ThreadResumeResponse>(
        "thread/resume",
        threadResumeParams,
      )
    : await appServer.request<ThreadStartResponse>(
        "thread/start",
        threadStartParams,
      );
}

function createSessionConfigAckMessage(
  sessionId: string,
  model?: string | null,
  requestedModel?: string | null,
  reasoningEffort?: string | null,
  requestedReasoningEffort?: string,
): SDKMessage | null {
  const parts: string[] = [];
  const normalizedModel = typeof model === "string" ? model.trim() : "";
  const normalizedRequestedModel =
    typeof requestedModel === "string" ? requestedModel.trim() : "";
  if (normalizedModel) {
    parts.push(normalizedModel);
  }
  const effortLabel =
    describeAcknowledgedSessionReasoningEffort(reasoningEffort);
  const configMismatch =
    (normalizedRequestedModel.length > 0 &&
      normalizedRequestedModel !== normalizedModel) ||
    (requestedReasoningEffort !== undefined &&
      requestedReasoningEffort !== reasoningEffort);
  if (effortLabel) {
    parts.push(effortLabel);
  }
  if (parts.length === 0) {
    return null;
  }
  return {
    type: "system",
    subtype: "config_ack",
    session_id: sessionId,
    content: `Codex acknowledged config: ${parts.join(" · ")}`,
    isSynthetic: true,
    configScope: "session",
    configMismatch,
    ...(normalizedModel ? { configModel: normalizedModel } : {}),
    ...(effortLabel ? { configThinking: effortLabel } : {}),
  } as SDKMessage;
}

function describeAcknowledgedSessionReasoningEffort(
  effort: string | null | undefined,
): string | null {
  return effort ? `effort ${effort}` : null;
}
