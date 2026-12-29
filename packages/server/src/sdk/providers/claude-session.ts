/**
 * A live Claude session: the Agent SDK query, the state its controls share,
 * and the `AgentSession` the provider returns for it.
 */

import type { ChildProcess } from "node:child_process";
import {
  type CanUseTool as SDKCanUseTool,
  type Query,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import {
  DEFAULT_CLAUDE_STEER_BACKGROUND_BASH,
  type EffortLevel,
  GOAL_COMMAND_NAME,
  type ModelInfo,
  routerModelSupportsThinking,
  type SlashCommand,
} from "@yep-anywhere/shared";
import { getLogger } from "../../logging/logger.js";
import type { SessionSandboxRuntime } from "../../session-sandbox.js";
import { isChildRunning } from "../../utils/processTree.js";
import { MessageQueue } from "../messageQueue.js";
import type {
  ProviderCommandResult,
  SDKMessage,
  UserMessage,
} from "../types.js";
import {
  type AgentctlSessionEnvBridge,
  createLaunchAgentctlSessionEnvBridge,
} from "./agentctl-session-env.js";
import { forceAbortedClaudeOnWindows } from "./claude-child-process.js";
import { createClaudeSessionSpawn } from "./claude-child-spawn.js";
import { normalizeClaudeContextUsage } from "./claude-context-breakdown.js";
import { probeClaudeControlLiveness } from "./claude-control-liveness.js";
import { prepareClaudeInput } from "./claude-delivery.js";
import { resolveLocalClaudeCodeExecutable } from "./claude-executable.js";
import {
  ClaudeGoalTracker,
  runClaudeGoalCommand,
  withClaudeGoalDetails,
} from "./claude-goal.js";
import type { ClaudePromptCacheRefreshOptions } from "./claude-helper-sessions.js";
import { wrapClaudeMessages } from "./claude-message-stream.js";
import {
  type ClaudeSdkModelInfo,
  mapClaudeSlashCommand,
  normalizedSlashCommandNameValue,
  withClaudeGoalAlias,
} from "./claude-model-catalog.js";
import {
  type ClaudeProviderHost,
  claudeHostSystemPrompt,
  claudeHostToolOptions,
} from "./claude-provider-host.js";
import { ClaudeProviderRetentionTracker } from "./claude-retention.js";
import {
  evaluateClaudeSessionOptionsUpdate,
  getClaudeSessionLaunchOptions,
} from "./claude-session-options.js";
import {
  claudeRouterSettings,
  claudeSettingSources,
} from "./claude-session-settings.js";
import {
  ClaudeSteerBackgroundController,
  waitForMessageYield,
} from "./claude-steer-background.js";
import {
  claudeToolOutputTmpRoots,
  withClaudeToolOutputPreviews,
} from "./claude-tool-output-preview.js";
import { ClaudeTurnEffort } from "./claude-turn-effort.js";
import type {
  AgentSession,
  PromptCacheRefreshResult,
  StartSessionOptions,
} from "./types.js";

/**
 * Use a spawn wrapper to capture the child process reference for liveness checks.
 * When true, stale detection can distinguish "process died silently" from
 * "process is busy with a long tool call". Set to false to revert to the
 * old time-only heuristic if the wrapper causes issues.
 */
const USE_SPAWN_WRAPPER = true;

/** The child environment and working directory one launch resolved. */
interface ClaudeSessionEnvironment {
  baseClaudeEnv: NodeJS.ProcessEnv;
  effectiveCwd: string;
}

/** Provider services a live session uses beyond those of a helper query. */
export interface ClaudeSessionHost extends ClaudeProviderHost {
  sessionEnvironment(
    options: StartSessionOptions,
  ): Promise<ClaudeSessionEnvironment>;
  getAvailableModels(): Promise<ModelInfo[]>;
  normalizeSupportedModels(models: ClaudeSdkModelInfo[]): Promise<ModelInfo[]>;
  refreshPromptCache(
    options: ClaudePromptCacheRefreshOptions,
  ): Promise<PromptCacheRefreshResult>;
}

/** Validate the launch, resolve its environment, then start Claude. */
export async function startClaudeSession(
  host: ClaudeSessionHost,
  options: StartSessionOptions,
): Promise<AgentSession> {
  const sessionOptions = getClaudeSessionLaunchOptions(options.sessionOptions);
  const environment = await host.sessionEnvironment(options);
  return new ClaudeSession(
    host,
    options,
    sessionOptions,
    environment,
  ).toAgentSession();
}

async function* withCleanup<T>(
  iterator: AsyncIterableIterator<T>,
  cleanup: () => void,
): AsyncIterableIterator<T> {
  try {
    yield* iterator;
  } finally {
    cleanup();
  }
}

/** Wrap our tool approval callback to match the SDK's expected type. */
function claudeToolApproval(
  onToolApproval: StartSessionOptions["onToolApproval"],
): SDKCanUseTool | undefined {
  return onToolApproval
    ? async (toolName, input, opts) => {
        console.log(`[canUseTool] Called for tool: ${toolName}`);
        const result = await onToolApproval(toolName, input, opts);
        console.log(`[canUseTool] Result for ${toolName}: ${result.behavior}`);
        // Convert our result to SDK's PermissionResult format
        if (result.behavior === "allow") {
          return {
            behavior: "allow" as const,
            updatedInput: (result.updatedInput ?? input) as Record<
              string,
              unknown
            >,
          };
        }
        return {
          behavior: "deny" as const,
          message: result.message ?? "Permission denied",
          interrupt: result.interrupt,
        };
      }
    : undefined;
}

/** Name the common SDK initialization failures; pass any other through. */
function claudeQueryStartError(error: unknown): unknown {
  if (error instanceof Error) {
    if (error.message.includes("Claude Code executable not found")) {
      return new Error(
        "Claude CLI not installed. Run: curl -fsSL https://claude.ai/install.sh | bash",
      );
    }
    if (error.message.includes("SPAWN") || error.message.includes("spawn")) {
      return new Error(`Failed to spawn Claude CLI process: ${error.message}`);
    }
  }
  return error;
}

class ClaudeSession {
  private readonly log = getLogger();
  private readonly queue = new MessageQueue(prepareClaudeInput);
  private readonly abortController = new AbortController();
  private readonly effectiveCwd: string;
  private readonly claudeEnv: NodeJS.ProcessEnv;
  private readonly agentctlSessionEnvBridge: AgentctlSessionEnvBridge | null;
  /** Spawns must use this runtime: it also mounts the bridge directory. */
  private readonly sessionSandbox: SessionSandboxRuntime | undefined;
  private readonly pathToClaudeCodeExecutable: string | undefined;
  /** The SDK may launch the child before `query()` returns. */
  private capturedProcess: ChildProcess | null = null;
  private readonly providerRetention: ClaudeProviderRetentionTracker;
  private selectedModel: string | undefined;
  private readonly turnEffort: ClaudeTurnEffort;
  private readonly sdkQuery: Query;
  /**
   * Claude keeps `/goal` in a session-scoped Stop hook with no query for it,
   * so YA reads the transcript rows the CLI writes for every transition and
   * owns the paused state itself (topics/emulated-slash-commands.md).
   */
  private readonly goalTracker: ClaudeGoalTracker;
  private goalCommandTail: Promise<void> = Promise.resolve();
  private readonly steerBackgroundController: ClaudeSteerBackgroundController;
  private readonly iterator: AsyncIterableIterator<SDKMessage>;

  constructor(
    private readonly host: ClaudeSessionHost,
    private readonly options: StartSessionOptions,
    private readonly sessionOptions: ReturnType<
      typeof getClaudeSessionLaunchOptions
    >,
    { baseClaudeEnv, effectiveCwd }: ClaudeSessionEnvironment,
  ) {
    this.effectiveCwd = effectiveCwd;
    const launchBridge = createLaunchAgentctlSessionEnvBridge({
      initialSessionId: options.publicSessionId ?? options.resumeSessionId,
      getSessionEnv: options.getSessionChildEnv,
      sessionSandbox: options.sessionSandbox,
    });
    this.agentctlSessionEnvBridge = launchBridge?.bridge ?? null;
    this.sessionSandbox = launchBridge
      ? launchBridge.sessionSandbox
      : options.sessionSandbox;
    this.claudeEnv = this.agentctlSessionEnvBridge
      ? this.agentctlSessionEnvBridge.extendEnv(baseClaudeEnv)
      : baseClaudeEnv;

    // Push the initial message into the queue (if provided)
    // If no message, the agent will wait until one is pushed
    if (options.initialMessage) {
      this.queue.push(options.initialMessage);
    }

    this.pathToClaudeCodeExecutable = resolveLocalClaudeCodeExecutable();
    this.providerRetention = new ClaudeProviderRetentionTracker(
      options.onProviderRetentionChange,
    );
    this.selectedModel = options.model;
    this.turnEffort = new ClaudeTurnEffort(
      () => this.sdkQuery,
      () => this.effortModel(),
      options.thinking,
      options.effort,
    );
    this.sdkQuery = this.openQuery();
    this.goalTracker = new ClaudeGoalTracker(
      effectiveCwd,
      options.restoredGoal,
    );
    this.steerBackgroundController = new ClaudeSteerBackgroundController({
      settings:
        options.claudeSteerBackgroundBash ??
        DEFAULT_CLAUDE_STEER_BACKGROUND_BASH,
      backgroundTask: (toolUseId) => this.sdkQuery.backgroundTasks(toolUseId),
      signal: this.abortController.signal,
    });
    this.iterator = this.openIterator();
  }

  /** The `AgentSession` the provider returns for this session. */
  toAgentSession(): AgentSession {
    const currentPid = () => this.capturedProcess?.pid;
    const isProcessAlive = USE_SPAWN_WRAPPER
      ? () =>
          this.capturedProcess !== null && isChildRunning(this.capturedProcess)
      : undefined;
    return {
      iterator: this.iterator,
      queue: this.queue,
      abort: () => this.abort(),
      steerUsesMessageQueue: true,
      steer: (message) => this.steer(message),
      isProcessAlive,
      probeLiveness: () =>
        probeClaudeControlLiveness(this.sdkQuery, { isProcessAlive }),
      get pid() {
        return currentPid();
      },
      getProviderRetention: () => this.providerRetention.getSnapshot(),
      refreshPromptCache: ({ sessionId }) => this.refreshPromptCache(sessionId),
      publishAgentctlSessionId: (sessionId, browserDebugEnvironment) => {
        this.agentctlSessionEnvBridge?.publishSessionId(
          sessionId,
          browserDebugEnvironment,
        );
      },
      setMaxThinkingTokens: (tokens) => this.turnEffort.setThinking(tokens),
      setEffort: (effort) => this.setEffort(effort),
      setSessionOptions: (requested) =>
        Promise.resolve(
          evaluateClaudeSessionOptionsUpdate(
            this.sessionOptions.resolved,
            requested,
          ),
        ),
      interrupt: async () => {
        await this.sdkQuery.interrupt();
        return true;
      },
      supportedModels: () => this.supportedModels(),
      supportedCommands: () => this.commandInventory(),
      // 'full' counts each category with the token-count API (~0.3 s); the
      // 'summary' estimate measured 15% high with a near-zero Messages row.
      getContextBreakdown: async () =>
        normalizeClaudeContextUsage(
          await this.sdkQuery.getContextUsage({ detail: "full" }),
        ),
      runProviderCommand: (command, argument) =>
        this.runProviderCommand(command, argument),
      setModel: (model) => this.setModel(model),
    };
  }

  /**
   * An explicit request for claude.ai connectors in a routed session outranks
   * the launch default; the strict config would drop them too.
   */
  private withoutMcpServers(): boolean {
    const { withoutMcpServers, routerLaunch } = this.options;
    return Boolean(withoutMcpServers && !routerLaunch?.claudeAiConnectors);
  }

  /** Create the SDK query with our message generator. */
  private openQuery(): Query {
    const { host, options, sessionSandbox, claudeEnv, sessionOptions } = this;
    try {
      return query({
        prompt: this.turnEffort.input(this.queue),
        options: {
          cwd: this.effectiveCwd,
          resume: options.resumeSessionId,
          // Claude writes a new session under YA's id (plan 150 step 4).
          sessionId: options.resumeSessionId ? undefined : options.newSessionId,
          resumeSessionAt: options.resumeSessionAt,
          ...(options.resumeSessionAt && options.resumeDropsTurn
            ? { resumeDropsTurn: options.resumeDropsTurn }
            : {}),
          abortController: this.abortController,
          // Pass permission mode to SDK for system prompt configuration.
          // However, for "bypassPermissions" we pass "default" to the SDK so it always
          // calls our canUseTool callback - we handle the bypass logic ourselves so
          // user questions still surface instead of being silently answered.
          permissionMode:
            options.permissionMode === "bypassPermissions"
              ? "default"
              : (options.permissionMode ?? "default"),
          canUseTool: claudeToolApproval(options.onToolApproval),
          systemPrompt: claudeHostSystemPrompt(host, options, sessionSandbox),
          settingSources: claudeSettingSources(options.bootInstructions),
          includePartialMessages: true,
          title: sessionOptions.sdk.title,
          promptSuggestions: sessionOptions.sdk.promptSuggestions,
          agentProgressSummaries: sessionOptions.sdk.agentProgressSummaries,
          model: host.modelForClaudeCode(options.model, options.gatewayRoute),
          thinking: options.thinking,
          effort: options.effort,
          pathToClaudeCodeExecutable: this.pathToClaudeCodeExecutable,
          env: claudeEnv,
          ...claudeHostToolOptions(
            host,
            { ...options, withoutMcpServers: this.withoutMcpServers() },
            sessionSandbox,
          ),
          ...(options.routerLaunch
            ? {
                settings: claudeRouterSettings(
                  host.getSettings(options.model, options.gatewayRoute),
                  options.routerLaunch,
                  claudeEnv.ANTHROPIC_CUSTOM_HEADERS,
                  options.bootInstructions,
                ),
              }
            : {}),
          hooks: {
            Stop: [
              {
                hooks: [
                  async (input) => {
                    this.providerRetention.observeStopHook(input);
                    return { continue: true };
                  },
                ],
              },
            ],
          },
          // Remote execution via SSH
          spawnClaudeCodeProcess:
            USE_SPAWN_WRAPPER || sessionSandbox
              ? createClaudeSessionSpawn({
                  routerLaunch: options.routerLaunch,
                  sessionSandbox,
                  resolvedExecutable: this.pathToClaudeCodeExecutable,
                  onChild: (child) => {
                    options.onProviderSpawned?.(child.pid);
                    this.capturedProcess = child;
                  },
                })
              : undefined,
        },
      });
    } catch (error) {
      this.agentctlSessionEnvBridge?.cleanup();
      throw claudeQueryStartError(error);
    }
  }

  /** Convert SDK messages to our internal types, observing each for the controls. */
  private openIterator(): AsyncIterableIterator<SDKMessage> {
    const bridge = this.agentctlSessionEnvBridge;
    const wrappedIterator = wrapClaudeMessages(this.sdkQuery, {
      signal: this.abortController.signal,
      providerRetention: this.providerRetention,
      goalTracker: this.goalTracker,
      getCommandInventory: () => this.commandInventory(),
      onMessage: async (message) => {
        if (message.type === "result") await this.turnEffort.complete();
        this.steerBackgroundController.observe(message);
      },
    });
    const previewedIterator = withClaudeToolOutputPreviews(wrappedIterator, {
      cwd: this.effectiveCwd,
      tmpRoots: claudeToolOutputTmpRoots(this.claudeEnv),
    });
    return bridge
      ? withCleanup(previewedIterator, () => bridge.cleanup())
      : previewedIterator;
  }

  private abort(): void {
    this.abortController.abort();
    forceAbortedClaudeOnWindows(this.capturedProcess);
    this.agentctlSessionEnvBridge?.cleanup();
  }

  /** The catalog entry whose effort levels the selected model offers. */
  private async effortModel(): Promise<ModelInfo> {
    const { routerLaunch } = this.options;
    const models = routerLaunch
      ? (routerLaunch.models ?? [])
      : await this.host.getAvailableModels();
    const model = models.find(
      (candidate) => candidate.id === (this.selectedModel ?? "default"),
    );
    if (!model)
      throw new Error(
        `No effort catalog for model ${this.selectedModel ?? "default"}`,
      );
    return model;
  }

  private async commandInventory(): Promise<SlashCommand[]> {
    return withClaudeGoalDetails(
      withClaudeGoalAlias(
        (await this.sdkQuery.supportedCommands()).map(mapClaudeSlashCommand),
      ),
      this.goalTracker.snapshot,
    );
  }

  private async steer(message: UserMessage): Promise<boolean> {
    const yielded = waitForMessageYield(
      this.queue,
      message,
      this.abortController.signal,
    );
    this.queue.push(
      this.steerBackgroundController.withoutToolCancellation(message),
    );
    void this.steerBackgroundController
      .backgroundAfter(yielded)
      .catch((error) => {
        this.log.warn(
          {
            event: "claude_steer_background_bash_failed",
            error: error instanceof Error ? error.message : String(error),
          },
          "Failed to background a foreground Claude Bash after steering",
        );
      });
    return true;
  }

  private refreshPromptCache(
    sessionId: string,
  ): Promise<PromptCacheRefreshResult> {
    const { options } = this;
    return this.host.refreshPromptCache({
      sessionId: options.nativeResumeSource?.native.id ?? sessionId,
      cwd: this.effectiveCwd,
      model: options.model,
      gatewayRoute: options.gatewayRoute,
      thinking: options.thinking,
      effort: options.effort,
      globalInstructions: options.globalInstructions,
      bootInstructions: options.bootInstructions,
      withoutMcpServers: this.withoutMcpServers(),
      pathToClaudeCodeExecutable: this.pathToClaudeCodeExecutable,
      env: this.claudeEnv,
      sessionSandbox: this.sessionSandbox,
    });
  }

  /** Not `async`: an unavailable level is refused synchronously. */
  private setEffort(effort?: EffortLevel): Promise<void> {
    const pinnedModels = this.options.routerLaunch?.models;
    if (
      pinnedModels &&
      !routerModelSupportsThinking(
        pinnedModels.find((m) => m.id === this.selectedModel),
        effort ? `on:${effort}` : "auto",
      )
    )
      throw new Error("Thinking level unavailable for the pinned account");
    return this.turnEffort.setEffort(effort);
  }

  private async supportedModels(): Promise<ModelInfo[]> {
    const { routerLaunch } = this.options;
    if (routerLaunch) return routerLaunch.models ?? [];
    const models = await this.sdkQuery.supportedModels();
    return this.host.normalizeSupportedModels(models);
  }

  private async runProviderCommand(
    command: string,
    argument?: string,
  ): Promise<ProviderCommandResult> {
    if (normalizedSlashCommandNameValue(command) !== GOAL_COMMAND_NAME) {
      return { handled: false };
    }
    // A Claude build without a native `/goal` gets YA's `/loop wish` alias
    // instead; that emulation owns the text and there is no goal to track.
    const commands = await this.sdkQuery.supportedCommands().catch(() => []);
    const native = commands.some(
      (entry) =>
        normalizedSlashCommandNameValue(entry.name) === GOAL_COMMAND_NAME,
    );
    if (!native) return { handled: false };
    // One goal command at a time: pause and resume each read the state
    // they are about to change.
    const operation = this.goalCommandTail.then(() =>
      runClaudeGoalCommand(argument, {
        tracker: this.goalTracker,
        // Goal text is a Claude local command, not a visible user turn. It
        // takes the most urgent lane because the lower lanes wait for a
        // boundary a goal loop never reaches: releasing the Stop hook is
        // what ends the turn, and that release is the message itself.
        send: (text) => {
          this.queue.push({
            text,
            priority: "now",
            metadata: { hidden: true },
          });
        },
      }),
    );
    this.goalCommandTail = operation.then(
      () => {},
      () => {},
    );
    return operation;
  }

  private async setModel(model?: string): Promise<void> {
    const pinnedModels = this.options.routerLaunch?.models;
    if (pinnedModels && !pinnedModels.some((m) => m.id === model))
      throw new Error("Model unavailable for the pinned account");
    await this.sdkQuery.setModel(this.host.modelForClaudeCode(model));
    this.selectedModel = model;
  }
}
