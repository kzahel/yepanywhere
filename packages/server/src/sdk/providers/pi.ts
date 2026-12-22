import {
  fromUrlProjectId,
  parseNativeSessionId,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { resolveNativeSessionRef } from "../../sessions/SessionIdentityStore.js";
import { assertProviderForkSource } from "./types.js";
/**
 * pi provider — Plan A: subprocess RPC mode (`pi --mode rpc`).
 *
 * pi (Mario Zechner's provider-agnostic coding agent, @earendil-works/pi) ships
 * a headless JSON-RPC front-door that is a peer of its TUI on one shared
 * AgentSessionRuntime — so this is "pi as shipped, headless", not TUI driving.
 * See topics/pi-provider.md for the full plan (Plan A here; Plan B = in-process
 * SDK).
 *
 * One `pi --mode rpc` child runs per YA session. Commands go to stdin as
 * LF-JSONL; stdout interleaves command responses, agent events, and extension
 * UI requests (see pi-rpc-client.ts). Each YA user turn sends `prompt` and
 * streams agent events until `agent_settled`, normalizing them to YA
 * SDKMessages.
 */

import { type ChildProcess, exec, execFile, spawn } from "node:child_process";
import { homedir } from "node:os";
import { realpath } from "node:fs/promises";
import { nativeStorageScope } from "./native-storage-scope.js";
import { readFirstLine } from "../../utils/jsonl.js";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import {
  EFFORT_LEVEL_ORDER,
  nearestGatewayEffortLevel,
  parseGatewayTemplateEffortRejection,
  type EffortLevel,
  type ModelCatalogStatus,
  type ModelInfo,
} from "@yep-anywhere/shared";
import { startAgentSelfSession } from "./agent-self.js";
import { getLogger } from "../../logging/logger.js";
import {
  fallbackModelCatalog,
  liveModelCatalog,
  modelCatalogError,
} from "./model-catalog-status.js";
import { whichCommand } from "../which-command.js";
import { MessageQueue } from "../messageQueue.js";
import { forkPiSessionFile } from "../../sessions/pi-fork.js";
import { PiSessionReader } from "../../sessions/pi-reader.js";
import type {
  ProviderCommandResult,
  ProviderLivenessProbeResult,
  SDKMessage,
} from "../types.js";
import {
  PI_EFFORT_RETRY_COMMAND,
  PI_EFFORT_RETRY_ENTRY_TYPE,
  type PiEffortRetryRecord,
  piEffortRetryNoticeId,
  piEffortRetryNoticeText,
  yepAnywherePiExtensionPath,
} from "./pi-effort-retry.js";
import { PiRpcClient } from "./pi-rpc-client.js";
import {
  attachPiPermissionBridge,
  PI_PERMISSION_GATE_ENV,
} from "./pi-permissions.js";
import {
  createPiSteering,
  type PiImageContent,
  type PreservedPiSteer,
  piSteeringCapabilities,
} from "./pi-steering.js";
import {
  createPiThinkingState,
  mapPiModels,
  PI_LAUNCH_INSTRUCTIONS_ENV,
  piContextBreakdown,
  piContextUsageFrame,
  piLaunchInstructionsText,
  type PiModel,
  piModelId,
  type PiThinkingState,
  piSlashCommands,
  readPiContextUsage,
  setPiEffort,
  setPiMaxThinkingTokens,
  setPiThinkingLevel,
} from "./pi-controls.js";
import { stripYaControlPlaneCredentials } from "./env-filter.js";
import {
  buildPiLaunchArgs,
  type PiLaunchTarget,
  resolvePiLaunchTarget,
  selectPiLaunchTarget,
} from "./pi-launch-target.js";
import {
  createPiStreamState,
  mapPiEvent,
  piUserImageBlock,
  type PiStreamState,
  resetPiAssistantStream,
  resetPiTurnStream,
} from "./pi-event-mapping.js";
import {
  type AgentProvider,
  type AgentSession,
  agentApiEnvironmentFor,
  agentServerEnvironmentFor,
  type AuthStatus,
  type ProviderForkOptions,
  type ProviderForkResult,
  type StartSessionOptions,
} from "./types.js";

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);
const PI_AGENT_SETTLED_MIN_VERSION = [0, 80, 4] as const;
/**
 * Pi answers `prompt` once it accepts, queues, or handles it; a handled
 * extension command answers only after its handler finishes. The response is
 * advisory (see `runSession`), so this bounds how long YA listens for it.
 */
const PI_PROMPT_RESPONSE_TIMEOUT_MS = 120_000;

/** Subset of pi's `RpcSessionState` we read from get_state. */
interface PiSessionState {
  sessionId: string;
  sessionFile?: string;
  isStreaming?: boolean;
  model?: PiModel | null;
  /** pi's active thinking level (`off`, `minimal`, … `max`). */
  thinkingLevel?: string;
}

interface PiModelSelection {
  provider: string;
  modelId: string;
}

interface PiRuntimeState {
  turnActive: boolean;
  effortRetryActive: boolean;
  lastRawProviderEventAt: Date | null;
  lastRawProviderEventSource: string | null;
}

export interface PiProviderConfig {
  /** Path to the pi binary; wins over PI_EXECUTABLE, else auto-detected. */
  piPath?: string;
  /** Override for testing (defaults to ~/.pi/agent/sessions). */
  sessionsDir?: string;
}

export function piVersionUsesAgentSettled(rawVersion: string): boolean | null {
  const match = rawVersion.match(/(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  const version = match.slice(1, 4).map((part) => Number.parseInt(part, 10));
  for (let i = 0; i < PI_AGENT_SETTLED_MIN_VERSION.length; i++) {
    const actual = version[i] ?? 0;
    const minimum = PI_AGENT_SETTLED_MIN_VERSION[i] ?? 0;
    if (actual !== minimum) return actual > minimum;
  }
  return true;
}

/**
 * YA EffortLevel → pi ThinkingLevel.
 *
 * Every level YA names is one of pi's own: its `THINKING_LEVELS` are off,
 * minimal, low, medium, high, xhigh and max (verified against installed Pi
 * 0.85.1, whose `--thinking` help states the same set), so each passes through
 * unchanged.
 */
function effortToThinkingLevel(effort: EffortLevel): string {
  return effort;
}

/** The pi thinking level a new session is set to, or undefined to keep pi's. */
function piStartupThinkingLevel(
  options: Pick<StartSessionOptions, "effort" | "thinking">,
): string | undefined {
  if (options.thinking?.type === "disabled") return "off";
  return options.effort ? effortToThinkingLevel(options.effort) : undefined;
}

/** A pi thinking level YA can lower from; `off` and `minimal` are not. */
function asEffortLevel(level: string | undefined): EffortLevel | undefined {
  return EFFORT_LEVEL_ORDER.find((candidate) => candidate === level);
}

/**
 * How many times one turn may be retried at a lower thinking level.
 *
 * A rejection normally names the whole accepted set, so the first retry lands
 * on a usable level; the cap is there for a server that refuses one level at a
 * time, and it stops well short of resending the same prompt indefinitely.
 */
const MAX_EFFORT_RETRIES_PER_TURN = 3;

/**
 * The level to retry at after a model server refused the current one.
 *
 * vLLM names the whole accepted set — "Supported types are xhigh (default),
 * medium, and low." — so the answer is the highest of those at or below what
 * was asked for. A server that only says the level is unusable gets one step
 * down YA's own order. Returns undefined when the failure is about something
 * else entirely, or when there is nothing lower left to try.
 */
export function loweredEffortForRejection(
  errorMessage: string,
  current: EffortLevel | undefined,
): EffortLevel | undefined {
  if (!current) return undefined;
  const narrowed = parseGatewayTemplateEffortRejection(errorMessage);
  if (narrowed) {
    const next = nearestGatewayEffortLevel(
      { levels: narrowed.levels },
      current,
    );
    return next && next !== current ? next : undefined;
  }
  if (!/reasoning[_ ]?effort|thinking level/iu.test(errorMessage)) {
    return undefined;
  }
  const below = EFFORT_LEVEL_ORDER.indexOf(current) - 1;
  return below >= 0 ? EFFORT_LEVEL_ORDER[below] : undefined;
}

function parsePiModelSelection(
  model: string | undefined,
): PiModelSelection | undefined {
  if (!model || model === "default" || model === "auto") {
    return undefined;
  }
  const slash = model.indexOf("/");
  if (slash <= 0 || slash === model.length - 1) {
    return undefined;
  }
  return { provider: model.slice(0, slash), modelId: model.slice(slash + 1) };
}

function isProcessStillAlive(proc: ChildProcess): boolean {
  return (
    typeof proc.pid === "number" &&
    proc.exitCode === null &&
    proc.signalCode === null
  );
}

/**
 * pi provider (RPC subprocess mode).
 */
export class PiProvider implements AgentProvider {
  readonly name = "pi" as const;
  readonly displayName = "pi";
  readonly supportsNativeResumeSource = true;
  readonly supportsInlineImages = true;
  // YA's pi extension holds each tool call for onToolApproval (pi-permissions.ts).
  readonly supportsPermissionMode = true;
  readonly supportsThinkingToggle = true;
  // pi's extension commands, prompt templates and skills, plus /compact.
  readonly supportsSlashCommands = true;
  readonly supportsSteering = true;
  readonly supportsSteerNow = false;
  readonly steering = piSteeringCapabilities;

  private readonly configuredPath?: string;
  private readonly sessionsDir?: string;
  private cachedModels: { at: number; models: ModelInfo[] } | null = null;
  private modelCatalogStatus: ModelCatalogStatus | undefined;
  private readonly cachedTerminalEvents = new Map<
    string,
    "agent_end" | "agent_settled"
  >();

  constructor(config: PiProviderConfig = {}) {
    this.configuredPath = config.piPath;
    this.sessionsDir = config.sessionsDir;
  }

  async isInstalled(): Promise<boolean> {
    return (await this.findPiLaunchTarget()) !== null;
  }

  async isAuthenticated(): Promise<boolean> {
    // pi resolves credentials per-model (auth.json / env keys). Treat "installed"
    // as usable; a missing key surfaces as a turn error, like opencode.
    return this.isInstalled();
  }

  async getAuthStatus(): Promise<AuthStatus> {
    const installed = await this.isInstalled();
    return {
      installed,
      authenticated: installed,
      enabled: installed,
      loginCommand: installed ? undefined : "pi",
    };
  }

  getModelCatalogStatus(): ModelCatalogStatus | undefined {
    return this.modelCatalogStatus;
  }

  /**
   * List models by briefly running an ephemeral `pi --mode rpc --no-session`
   * and querying get_available_models. Cached for 5 minutes or until
   * `forceRefresh`; falls back to a single "default" entry on any failure so
   * the provider still appears.
   */
  async getAvailableModels(options?: {
    forceRefresh?: boolean;
  }): Promise<ModelInfo[]> {
    const fresh =
      options?.forceRefresh !== true &&
      this.cachedModels &&
      Date.now() - this.cachedModels.at < 5 * 60_000;
    if (fresh && this.cachedModels) {
      return this.cachedModels.models;
    }

    const defaultModel: ModelInfo = {
      id: "default",
      name: "Default",
      description: "pi default model",
    };
    const fallback: ModelInfo[] = [defaultModel];

    const piTarget = await this.findPiLaunchTarget();
    if (!piTarget) {
      this.modelCatalogStatus = fallbackModelCatalog("pi is not installed");
      return fallback;
    }

    let proc: ChildProcess | undefined;
    try {
      proc = spawn(
        piTarget.command,
        buildPiLaunchArgs(piTarget, ["--mode", "rpc", "--no-session"]),
        {
          cwd: homedir(),
          stdio: ["pipe", "pipe", "pipe"],
          env: stripYaControlPlaneCredentials(process.env),
        },
      );
      const client = new PiRpcClient(proc);
      const response = await client.request(
        { type: "get_available_models" },
        10000,
      );
      const models =
        response.success && response.data
          ? mapPiModels((response.data as { models?: PiModel[] }).models ?? [])
          : [];
      const result = models.length > 0 ? [defaultModel, ...models] : fallback;
      this.cachedModels = { at: Date.now(), models: result };
      this.modelCatalogStatus =
        models.length > 0
          ? liveModelCatalog()
          : fallbackModelCatalog("pi returned no models");
      return result;
    } catch (error) {
      getLogger().debug({ error }, "pi: model listing failed; using fallback");
      this.modelCatalogStatus = fallbackModelCatalog(modelCatalogError(error));
      return fallback;
    } finally {
      proc?.kill("SIGTERM");
    }
  }

  private async nativeResumeFile(
    options: StartSessionOptions,
    env: NodeJS.ProcessEnv,
  ): Promise<string | undefined> {
    const source = options.nativeResumeSource;
    if (!source) return undefined;
    if (!options.resumeSessionId || !source.filePath)
      throw new Error(
        "Pi continuation requires its native id and session file",
      );
    assertProviderForkSource(
      {
        nativeSessionId: parseNativeSessionId(options.resumeSessionId),
        nativeSource: source,
      },
      this.name,
    );
    if (options.executor || options.sessionSandbox)
      throw new Error(
        "Pi scoped continuation requires its local session store",
      );
    // homedir() below describes this process. Do not certify it as the child's
    // namespace if remoteEnv changes its native home resolution.
    for (const [key, value] of Object.entries(options.remoteEnv ?? {})) {
      const name = process.platform === "win32" ? key.toUpperCase() : key;
      if (
        (name === "HOME" || name === "USERPROFILE") &&
        value !== process.env[name]
      ) {
        throw new Error("Pi continuation cannot change its native home");
      }
    }
    const cwd = await realpath(options.cwd);
    const expandHome = (value: string) =>
      value.replace(/^~(?=$|[/\\])/, homedir());
    const agentDir = resolve(
      cwd,
      expandHome(env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")),
    );
    const root = await realpath(join(agentDir, "sessions"));
    if (root !== source.native.storageScope)
      throw new Error("Pi continuation is outside the launch session store");
    const file = await realpath(source.filePath);
    const inside = (parent: string) => {
      const part = relative(parent, file);
      return (
        part !== "" &&
        part !== ".." &&
        !part.startsWith(".." + (process.platform === "win32" ? "\\" : "/")) &&
        !isAbsolute(part)
      );
    };
    if (!inside(root))
      throw new Error("Pi continuation file is outside its native namespace");
    if (
      env.PI_CODING_AGENT_SESSION_DIR &&
      !inside(
        await realpath(
          resolve(cwd, expandHome(env.PI_CODING_AGENT_SESSION_DIR)),
        ),
      )
    )
      throw new Error(
        "Pi continuation file conflicts with the configured session directory",
      );
    if ((await realpath(fromUrlProjectId(source.projectId))) !== cwd)
      throw new Error(
        "Pi continuation cannot change its native working project",
      );
    const line = await readFirstLine(file, 1024 * 1024);
    if (!line)
      throw new Error(
        "Pi continuation requires a bounded native session header",
      );
    const header = JSON.parse(line);
    if (
      header?.type !== "session" ||
      header.id !== source.native.id ||
      typeof header.cwd !== "string" ||
      !isAbsolute(header.cwd) ||
      (await realpath(header.cwd)) !== cwd
    )
      throw new Error(
        "Pi continuation header does not match its native address/project",
      );
    return file;
  }

  async getNewSessionNamespace(cwd: string) {
    const agentDir = (
      process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent")
    ).replace(/^~(?=$|[/\\])/, homedir());
    const storageScope = await nativeStorageScope(
      resolve(await realpath(cwd), agentDir, "sessions"),
    );
    const readerRoot =
      this.sessionsDir ??
      process.env.PI_SESSIONS_DIR ??
      join(homedir(), ".pi", "agent", "sessions");
    if (
      readerRoot &&
      (await nativeStorageScope(resolve(cwd, readerRoot))) !== storageScope
    )
      throw new Error(
        "Pi creation requires the reader and native session store to match",
      );
    return { family: "pi" as const, storageScope };
  }

  /**
   * Start a pi session. Local pi runs its tools unsandboxed in this host's
   * user namespace, so the v0 API and Machine Control reach it the way they
   * reach Claude: through its environment and system prompt.
   */
  async startSession(options: StartSessionOptions): Promise<AgentSession> {
    return startAgentSelfSession(this.name, options, (resolved) =>
      this.startSessionInternal(resolved),
    );
  }

  private async startSessionInternal(
    options: StartSessionOptions,
  ): Promise<AgentSession> {
    const log = getLogger();
    const launchInstructions = piLaunchInstructionsText(options);
    const env: NodeJS.ProcessEnv = {
      // Ambient YA credentials never reach pi; this launch's own grants do.
      ...stripYaControlPlaneCredentials({
        ...process.env,
        ...options.remoteEnv,
      }),
      ...options.agentEnvironment,
      ...agentServerEnvironmentFor(options),
      ...agentApiEnvironmentFor(options),
      // Gate tools only when YA can answer; spawn drops undefined values.
      [PI_PERMISSION_GATE_ENV]: options.onToolApproval ? "1" : undefined,
      // Read and removed immediately on extension load so children never see it.
      [PI_LAUNCH_INSTRUCTIONS_ENV]: launchInstructions,
    };
    if (options.publicSessionId && !options.resumeSessionId) {
      if (
        env.PI_CODING_AGENT_DIR !== process.env.PI_CODING_AGENT_DIR ||
        env.PI_CODING_AGENT_SESSION_DIR !==
          process.env.PI_CODING_AGENT_SESSION_DIR ||
        env.HOME !== process.env.HOME ||
        env.USERPROFILE !== process.env.USERPROFILE
      )
        throw new Error(
          "Pi creation cannot change its native storage environment",
        );
      await this.getNewSessionNamespace(options.cwd);
    }
    const resumeFile = await this.nativeResumeFile(options, env);
    const piTarget = await this.findPiLaunchTarget();
    if (!piTarget) {
      return this.errorSession("pi CLI not found");
    }
    const terminalEvent = await this.getPiTerminalEvent(piTarget);
    if (!terminalEvent) {
      return this.errorSession(
        "Unable to determine pi RPC lifecycle support from `pi --version`",
      );
    }

    const args = ["--mode", "rpc", "--extension", yepAnywherePiExtensionPath()];
    if (options.model && options.model !== "default") {
      args.push("--model", options.model);
    }
    if (options.resumeSessionId) {
      args.push("--session", resumeFile ?? options.resumeSessionId);
    }

    let proc: ChildProcess;
    try {
      proc = spawn(piTarget.command, buildPiLaunchArgs(piTarget, args), {
        cwd: options.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        env,
      });
    } catch (error) {
      return this.errorSession(
        `Failed to spawn pi: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    proc.stderr?.on("data", (chunk: Buffer) => {
      log.debug({ line: chunk.toString().trim() }, "pi stderr");
    });

    const client = new PiRpcClient(proc);
    const abortController = new AbortController();
    const detachPermissionBridge = attachPiPermissionBridge(client, {
      onToolApproval: options.onToolApproval,
      signal: abortController.signal,
    });

    // Resolve the pi session id synchronously (relative to Supervisor startup)
    // so the first init yield carries the native binding.
    let sessionId: string;
    let piThinkingLevel: string | undefined;
    let piModel: string | undefined;
    let extensionLoaded: boolean | undefined;
    try {
      const state = await client.request({ type: "get_state" }, 10000);
      if (!state.success) {
        throw new Error(state.error ?? "get_state failed");
      }
      sessionId = parseNativeSessionId(
        (state.data as PiSessionState).sessionId,
      );
      piThinkingLevel = (state.data as PiSessionState).thinkingLevel;
      piModel = piModelId((state.data as PiSessionState).model);
      if (options.onToolApproval) {
        extensionLoaded = await this.hasEffortRetryCommand(client);
        if (!extensionLoaded) {
          throw new Error("pi permission gate extension did not load");
        }
      }
      if (options.publicSessionId && !options.resumeSessionId) {
        const namespace = await this.getNewSessionNamespace(options.cwd);
        const file = (state.data as PiSessionState).sessionFile;
        if (typeof file !== "string")
          throw new Error("Pi creation requires a native session file");
        const nativeFile = await nativeStorageScope(resolve(options.cwd, file));
        const part = relative(namespace.storageScope, nativeFile);
        if (
          !part ||
          part === ".." ||
          part.startsWith(".." + (process.platform === "win32" ? "\\" : "/")) ||
          isAbsolute(part) ||
          // PiSessionReader enumerates exactly root/<project>/*.jsonl.
          part.split(sep).length !== 2 ||
          !part.endsWith(".jsonl")
        )
          throw new Error(
            "Pi created outside the discoverable launch session store",
          );
      }
      if (resumeFile) {
        const current = state.data as PiSessionState;
        if (
          current.sessionId !== options.resumeSessionId ||
          typeof current.sessionFile !== "string" ||
          (await realpath(resolve(options.cwd, current.sessionFile))) !==
            resumeFile
        )
          throw new Error("Pi opened a different native session file or id");
      }
    } catch (error) {
      detachPermissionBridge();
      proc.kill("SIGTERM");
      return this.errorSession(
        `pi session did not start: ${error instanceof Error ? error.message : String(error)}`,
        proc,
      );
    }
    log.info({ sessionId, cwd: options.cwd }, "pi RPC session ready");

    // Best-effort thinking level: off when thinking is disabled, else the
    // requested effort, else pi's own default for the model. Confirm effective
    // level in case pi clamped the requested value.
    const startupLevel = piStartupThinkingLevel(options);
    let effectiveStartupLevel = startupLevel;
    if (startupLevel) {
      effectiveStartupLevel = await setPiThinkingLevel(
        client,
        startupLevel,
      ).catch(() => startupLevel);
    }
    const thinking = createPiThinkingState(
      options,
      piThinkingLevel,
      effectiveStartupLevel,
    );
    thinking.model = piModel;

    const queue = new MessageQueue();
    const runtime: PiRuntimeState = {
      turnActive: false,
      effortRetryActive: false,
      lastRawProviderEventAt: null,
      lastRawProviderEventSource: null,
    };
    const steering = createPiSteering(
      client,
      () =>
        runtime.turnActive &&
        !runtime.effortRetryActive &&
        !abortController.signal.aborted &&
        isProcessStillAlive(proc),
      (message) => {
        queue.acknowledgeNativeSteer(message);
        if (message.uuid)
          options.onNativeInputConsumed?.(sessionId, message.uuid);
      },
    );
    if (options.initialMessage) {
      queue.push(options.initialMessage);
    }

    const iterator = this.runSession(
      client,
      proc,
      sessionId,
      queue,
      abortController.signal,
      options,
      runtime,
      terminalEvent,
      thinking,
      {
        detachPermissionBridge,
        extensionLoaded,
        markSteersDelivered: steering.markDelivered,
        takePreservedSteers: steering.takePreserved,
      },
    );

    return {
      iterator,
      queue,
      steerConsumptionReported: steering.steerConsumptionReported,
      steer: steering.steer,
      interrupt: steering.interrupt,
      abort: () => {
        // The consumer may abort before its first iterator pull installs hooks.
        detachPermissionBridge();
        proc.kill("SIGTERM");
        abortController.abort();
      },
      isProcessAlive: () => isProcessStillAlive(proc),
      probeLiveness: () => this.probeLiveness(client, proc),
      getProviderActivity: () => ({
        lastRawProviderEventAt: runtime.lastRawProviderEventAt,
        lastRawProviderEventSource: runtime.lastRawProviderEventSource,
      }),
      supportedModels: () => this.getAvailableModels(),
      setModel: async (model?: string) => {
        const sel = parsePiModelSelection(model);
        if (!sel) return;
        const response = await client.request({
          type: "set_model",
          provider: sel.provider,
          modelId: sel.modelId,
        });
        if (!response.success)
          throw new Error(response.error ?? "Pi rejected the model selection");
        thinking.model = `${sel.provider}/${sel.modelId}`;
      },
      setEffort: (effort?: EffortLevel) =>
        setPiEffort(client, thinking, effort),
      setMaxThinkingTokens: (tokens: number | null) =>
        setPiMaxThinkingTokens(client, thinking, tokens),
      supportedCommands: () => piSlashCommands(client),
      getContextBreakdown: () => piContextBreakdown(client, thinking.model),
      runProviderCommand: (command, argument) =>
        this.runProviderCommand(client, command, argument),
      sessionId,
      get pid() {
        return proc.pid;
      },
    };
  }

  async forkSession(options: ProviderForkOptions): Promise<ProviderForkResult> {
    assertProviderForkSource(options, this.name);
    if (options.boundary && options.boundary.kind !== "entry") {
      throw new Error("Pi fork requires an entry boundary");
    }
    const reader = new PiSessionReader({
      sessionsDir: this.sessionsDir,
      projectPath: options.cwd,
    });
    const sourcePath =
      options.nativeSource?.filePath ??
      (await reader.getSessionFilePath(options.nativeSessionId));
    const sourceNative =
      options.nativeSource?.native ??
      (await reader.getNativeSessionRef(options.nativeSessionId));
    if (!sourcePath || !sourceNative) {
      throw new Error(`Pi session ${options.nativeSessionId} was not found`);
    }
    if (options.nativeSource) {
      const launchRoot = join(
        process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"),
        "sessions",
      );
      if (
        (await realpath(launchRoot).catch(() => undefined)) !==
          sourceNative.storageScope ||
        options.nativeSource.projectId !== toUrlProjectId(options.cwd)
      )
        throw new Error(
          "Pi copy source is outside the launch transcript store or project; scoped resume is not qualified",
        );
    }
    const fork = await forkPiSessionFile({
      sourcePath,
      cwd: options.cwd,
      upToMessageId:
        options.boundary?.kind === "entry"
          ? options.boundary.entryId
          : options.upToMessageId,
    });
    const nativeChildId = parseNativeSessionId(fork.sessionId);
    return {
      nativeSessionId: nativeChildId,
      filePath: fork.filePath,
      native: await resolveNativeSessionRef(
        "pi",
        sourceNative.storageScope,
        nativeChildId,
      ),
      transcriptProjectId: toUrlProjectId(options.cwd),
    };
  }

  /**
   * Native command dispatch. pi owns /compact (RPC `compact`); everything else
   * falls back to normal turn delivery.
   */
  private async runProviderCommand(
    client: PiRpcClient,
    command: string,
    argument?: string,
  ): Promise<ProviderCommandResult> {
    const normalized = command.replace(/^\//, "").trim().toLowerCase();
    if (normalized !== "compact") {
      return { handled: false };
    }
    try {
      const r = await client.request(
        {
          type: "compact",
          ...(argument ? { customInstructions: argument } : {}),
        },
        120000,
      );
      if (!r.success)
        return { handled: true, error: r.error ?? "compact failed" };
      const data = r.data as Record<string, unknown> | undefined;
      if (
        !data ||
        typeof data.summary !== "string" ||
        !data.summary.trim() ||
        typeof data.firstKeptEntryId !== "string" ||
        !data.firstKeptEntryId ||
        typeof data.tokensBefore !== "number" ||
        !Number.isFinite(data.tokensBefore) ||
        data.tokensBefore < 0
      )
        return {
          handled: true,
          error: "Pi compact returned invalid completion evidence",
          uncertain: true,
        };
      // Pi persists the compaction and clears its busy state before replying.
      return { handled: true, completion: "completed" };
    } catch (error) {
      return {
        handled: true,
        error: error instanceof Error ? error.message : String(error),
        uncertain: true,
      };
    }
  }

  private async probeLiveness(
    client: PiRpcClient,
    proc: ChildProcess,
  ): Promise<ProviderLivenessProbeResult> {
    const checkedAt = new Date();
    if (!isProcessStillAlive(proc)) {
      return {
        status: "unavailable",
        source: "pi:process",
        detail: "pi process is not alive",
        checkedAt,
      };
    }
    try {
      const r = await client.request({ type: "get_state" }, 5000);
      if (!r.success) {
        return {
          status: "error",
          source: "pi:get_state",
          detail: r.error ?? "get_state failed",
          checkedAt,
        };
      }
      const streaming = (r.data as PiSessionState).isStreaming === true;
      return {
        status: streaming ? "active" : "idle",
        source: "pi:get_state",
        detail: streaming ? "pi is streaming" : "pi is idle",
        checkedAt,
      };
    } catch (error) {
      return {
        status: "error",
        source: "pi:get_state",
        detail: error instanceof Error ? error.message : String(error),
        checkedAt,
      };
    }
  }

  /**
   * Session loop. Process + RPC client are already up and the session id is
   * known. Yields an init message first, then per queued user turn sends a
   * `prompt` and streams agent events until `agent_settled`.
   */
  private async *runSession(
    client: PiRpcClient,
    proc: ChildProcess,
    sessionId: string,
    queue: MessageQueue,
    signal: AbortSignal,
    options: StartSessionOptions,
    runtime: PiRuntimeState,
    terminalEvent: PiStreamState["terminalEvent"],
    thinking: PiThinkingState = createPiThinkingState(options, undefined),
    hooks: {
      detachPermissionBridge?: () => void;
      extensionLoaded?: boolean;
      markSteersDelivered?: (source?: "user_message" | "turn_complete") => void;
      takePreservedSteers?: () => PreservedPiSteer[];
    } = {},
  ): AsyncIterableIterator<SDKMessage> {
    const log = getLogger();

    // Shared event buffer fed by the single stdout subscription, drained both
    // during active turns and while idle (e.g. manual /compact boundaries).
    const events: SDKMessage[] = [];
    let wake: (() => void) | null = null;
    let processExited = false;
    const input = queue[Symbol.asyncIterator]();
    /** Whether a run started since the current turn's latest prompt send. */
    let runStartedSinceSend = false;

    const stream = createPiStreamState(terminalEvent);

    // `thinking` is what this session asks for now. A refused turn lowers it
    // so the next turn starts from the level that worked; while YA has not
    // chosen one, pi's own active level (a fresh session's `medium`) is as
    // retryable as a picked one. Live controls change it between turns.

    /** Whether this pi loaded YA's extension command; asked on first need. */
    let effortRetryCommandLoaded: Promise<boolean> | undefined =
      hooks.extensionLoaded !== undefined
        ? Promise.resolve(hooks.extensionLoaded)
        : undefined;

    const unsubscribe = client.subscribe((event) => {
      runtime.lastRawProviderEventAt = new Date();
      runtime.lastRawProviderEventSource = `pi:event:${event.type}`;
      if (event.type === "agent_start") {
        runStartedSinceSend = true;
        runtime.turnActive = true;
      } else if (event.type === terminalEvent) {
        runtime.turnActive = false;
      } else if (
        event.type === "message_start" &&
        (event.message as { role?: unknown } | undefined)?.role === "user"
      ) {
        hooks.markSteersDelivered?.();
      }
      if (
        event.type === "thinking_level_changed" &&
        typeof event.level === "string"
      )
        thinking.level = event.level;
      for (const sdk of mapPiEvent(event, sessionId, stream)) {
        events.push(sdk);
      }
      wake?.();
    });
    const onExit = () => {
      processExited = true;
      runtime.turnActive = false;
      void input.return();
      wake?.();
    };
    proc.once("exit", onExit);
    if (proc.exitCode != null || proc.signalCode != null) onExit();

    const abortHandler = () => {
      runtime.turnActive = false;
      log.info({ sessionId }, "Aborting pi process");
      proc.kill("SIGTERM");
      void input.return();
      wake?.();
    };
    signal.addEventListener("abort", abortHandler);
    if (signal.aborted) abortHandler();

    try {
      // Keep startup inside the cleanup boundary: consumers can stop at init.
      yield {
        type: "system",
        subtype: "init",
        session_id: sessionId,
        cwd: options.cwd,
      } as SDKMessage;

      let nextInput: Promise<IteratorResult<SDKUserMessage>> | null = null;
      while (!signal.aborted && !processExited) {
        while (events.length > 0) {
          const passive = events.shift();
          if (passive) yield passive;
        }
        nextInput ??= input.next();
        const raced = await Promise.race([
          nextInput.then((result) => ({ kind: "input" as const, result })),
          new Promise<{ kind: "wake" }>((resolve) => {
            wake = () => resolve({ kind: "wake" });
          }),
        ]);
        wake = null;
        if (raced.kind === "wake") continue;
        nextInput = null;
        if (raced.result.done) break;
        const message = raced.result.value;
        if (signal.aborted || processExited) break;

        // Launch instructions travel in pi's system prompt, never this text.
        const rawText = this.extractText(message);
        const rawImages = this.extractImages(message);
        const preservedSteers = hooks.takePreservedSteers?.() ?? [];
        const text =
          preservedSteers.length > 0
            ? [...preservedSteers.map((steer) => steer.text), rawText]
                .filter(Boolean)
                .join("\n\n")
            : rawText;
        const images =
          preservedSteers.length > 0
            ? [
                ...preservedSteers.flatMap((steer) => steer.images),
                ...rawImages,
              ]
            : rawImages;

        yield {
          type: "user",
          uuid: message.uuid,
          session_id: sessionId,
          message: {
            role: "user",
            content: rawImages.length
              ? [
                  ...(rawText
                    ? [{ type: "text" as const, text: rawText }]
                    : []),
                  ...rawImages.map(({ data, mimeType }) =>
                    piUserImageBlock(data, mimeType),
                  ),
                ]
              : rawText,
          },
        } as SDKMessage;

        // `agent_settled` flips this true after retries, compaction, and queued
        // continuations finish; the drain loop stops only at that boundary.
        let turnComplete = false;
        let effortRetries = 0;
        resetPiTurnStream(stream);
        // A prompt that starts no run never reaches `agent_settled`: an
        // extension command or input handler consumed it (Pi 0.99+ reports
        // `disposition: "handled"`), or Pi rejected it before acceptance. Its
        // response ends the turn instead. A handled command may still start
        // its own run, so the turn ends only when none started and Pi reports
        // itself idle. Older Pi omits the disposition, and only the settled
        // event ends the turn there.
        let promptEnd: SDKMessage | null = null;
        let promptSends = 0;
        const sendPrompt = () => {
          const send = ++promptSends;
          runStartedSinceSend = false;
          const endTurn = (error?: string) => {
            if (send !== promptSends) return;
            runtime.turnActive = false;
            promptEnd = {
              type: "result",
              session_id: sessionId,
              ...(error ? { error } : {}),
            } as SDKMessage;
            wake?.();
          };
          client
            .request(
              {
                type: "prompt",
                message: text,
                ...(images.length > 0 ? { images } : {}),
              },
              PI_PROMPT_RESPONSE_TIMEOUT_MS,
            )
            .then(async (response) => {
              if (send !== promptSends) return;
              if (!response.success) {
                endTurn(response.error ?? "pi rejected the prompt");
                return;
              }
              if (message.uuid)
                options.onNativeInputConsumed?.(sessionId, message.uuid);
              const disposition = (
                response.data as { disposition?: unknown } | undefined
              )?.disposition;
              if (disposition !== "handled" || runStartedSinceSend) return;
              const state = await client.request({ type: "get_state" }, 5000);
              if (
                runStartedSinceSend ||
                !state.success ||
                (state.data as PiSessionState).isStreaming === true
              ) {
                return;
              }
              endTurn();
            })
            .catch((error: unknown) => {
              log.debug(
                { sessionId, err: error },
                "pi prompt response unavailable; waiting for agent_settled",
              );
            });
        };
        sendPrompt();

        while (!turnComplete && !signal.aborted) {
          if (promptEnd && events.length === 0) {
            yield promptEnd;
            break;
          }
          while (events.length > 0) {
            const sdk = events.shift();
            if (!sdk) continue;
            if (sdk.type === "result") {
              // A turn the model server refused because of the thinking level
              // is retried lower rather than handed back as a failure: the
              // level came from a picker that offered it, so the user has no
              // way to know which of the offered levels this model takes.
              const current = thinking.effort ?? asEffortLevel(thinking.level);
              const lowered =
                sdk.error && effortRetries < MAX_EFFORT_RETRIES_PER_TURN
                  ? loweredEffortForRejection(String(sdk.error), current)
                  : undefined;
              if (current && lowered) {
                effortRetries += 1;
                runtime.effortRetryActive = true;
                const record: PiEffortRetryRecord = {
                  refusedLevel: current,
                  retryLevel: lowered,
                  error: String(sdk.error),
                };
                try {
                  effortRetryCommandLoaded ??=
                    this.hasEffortRetryCommand(client);
                  // Set aside before changing the level: pi records the level
                  // change on its active branch, which the set-aside moves.
                  const setAside = (await effortRetryCommandLoaded)
                    ? await this.setAsideRefusedTurn(client, record, sessionId)
                    : { ok: false };
                  thinking.effort = lowered;
                  thinking.level = await setPiThinkingLevel(
                    client,
                    lowered,
                  ).catch(() => lowered);
                  yield this.effortRetryNotice(
                    sessionId,
                    record,
                    setAside.ok,
                    setAside.entryId,
                  );
                  if (setAside.ok) {
                    resetPiAssistantStream(stream);
                    sendPrompt();
                    continue;
                  }
                } finally {
                  runtime.effortRetryActive = false;
                }
              }
              turnComplete = true;
              hooks.markSteersDelivered?.("turn_complete");
              yield* this.withContextUsage(client, sessionId, thinking, sdk);
              continue;
            }
            yield sdk;
          }
          if (turnComplete) break;
          if (processExited) {
            yield {
              type: "result",
              session_id: sessionId,
              error: "pi process exited mid-turn",
            } as SDKMessage;
            break;
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
            setTimeout(resolve, 200);
          });
          wake = null;
        }
      }
    } finally {
      runtime.turnActive = false;
      runtime.effortRetryActive = false;
      hooks.detachPermissionBridge?.();
      unsubscribe();
      await input.return();
      proc.off("exit", onExit);
      signal.removeEventListener("abort", abortHandler);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGTERM");
      }
    }
  }

  /**
   * A settled turn's result with pi's context reading: a meter frame, and the
   * model's window on the result, where Process records observed windows.
   */
  private async *withContextUsage(
    client: PiRpcClient,
    sessionId: string,
    thinking: PiThinkingState,
    result: SDKMessage,
  ): AsyncGenerator<SDKMessage> {
    const usage = await readPiContextUsage(client, 2_000).catch(
      () => undefined,
    );
    if (!usage) {
      yield result;
      return;
    }
    const frame = piContextUsageFrame(sessionId, usage);
    if (frame) yield frame;
    yield thinking.model
      ? ({
          ...result,
          modelUsage: {
            [thinking.model]: { contextWindow: usage.contextWindow },
          },
        } as SDKMessage)
      : result;
  }

  /** Whether pi loaded YA's extension, so its command will not reach the model. */
  private async hasEffortRetryCommand(client: PiRpcClient): Promise<boolean> {
    try {
      const response = await client.request({ type: "get_commands" });
      const commands =
        (response.data as { commands?: { name?: unknown; source?: unknown }[] })
          ?.commands ?? [];
      return (
        response.success &&
        commands.some(
          (command) =>
            command.name === PI_EFFORT_RETRY_COMMAND &&
            command.source === "extension",
        )
      );
    } catch {
      return false;
    }
  }

  /**
   * Move pi's session back to before the refused prompt, recording the refusal.
   *
   * Sending the prompt again without this leaves it in the model context and
   * the session file twice: pi keeps the refused prompt and drops only its
   * error reply from what it sends. True only when the extension command ran
   * without an `extension_error`.
   */
  private async setAsideRefusedTurn(
    client: PiRpcClient,
    record: PiEffortRetryRecord,
    sessionId: string,
  ): Promise<{ ok: boolean; entryId?: string }> {
    const failures: string[] = [];
    let entryId: string | undefined;
    const stopObserving = client.onExtensionError((event) => {
      if (event.extensionPath === `command:${PI_EFFORT_RETRY_COMMAND}`) {
        failures.push(event.error ?? "unknown error");
      }
    });
    const unsubscribe = client.subscribe((event) => {
      if (event.type !== "entry_appended") return;
      const entry = event.entry as
        | { type?: unknown; customType?: unknown; id?: unknown }
        | undefined;
      if (
        entry?.type === "custom" &&
        entry.customType === PI_EFFORT_RETRY_ENTRY_TYPE &&
        typeof entry.id === "string" &&
        entry.id
      ) {
        entryId = entry.id;
      }
    });
    try {
      const response = await client.request({
        type: "prompt",
        message: `/${PI_EFFORT_RETRY_COMMAND} ${JSON.stringify(record)}`,
      });
      if (response.success && failures.length === 0)
        return { ok: true, entryId };
      getLogger().warn(
        { sessionId, failures, error: response.error },
        "pi: refused turn could not be set aside; not resending it",
      );
      return { ok: false };
    } catch (error) {
      getLogger().warn(
        { sessionId, error },
        "pi: refused turn could not be set aside; not resending it",
      );
      return { ok: false };
    } finally {
      unsubscribe();
      stopObserving();
    }
  }

  /**
   * Say that the model refused the thinking level, and what happens next.
   *
   * An assistant message rather than a transient status: the user chose a level
   * the picker offered, and the record of the model refusing it belongs in the
   * transcript beside the answer that level did not produce. When the turn was
   * set aside, pi's session also holds the record, and the reader shows the
   * same text from it under the same custom-entry id.
   */
  private effortRetryNotice(
    sessionId: string,
    record: PiEffortRetryRecord,
    resent: boolean,
    entryId?: string,
  ): SDKMessage {
    return {
      type: "assistant",
      session_id: sessionId,
      uuid: piEffortRetryNoticeId(resent, entryId),
      message: {
        role: "assistant",
        content: piEffortRetryNoticeText(record, resent),
      },
    } as SDKMessage;
  }

  private errorSession(errorMsg: string, proc?: ChildProcess): AgentSession {
    const queue = new MessageQueue();
    return {
      iterator: (async function* () {
        yield { type: "error", error: errorMsg } as SDKMessage;
      })(),
      queue,
      abort: () => {
        proc?.kill("SIGTERM");
      },
      ...(proc
        ? { pid: proc.pid, isProcessAlive: () => isProcessStillAlive(proc) }
        : {}),
    };
  }

  private extractText(message: SDKUserMessage): string {
    const content = message.message?.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .flatMap((block) =>
          typeof block === "object" && block !== null && block.type === "text"
            ? [block.text]
            : [],
        )
        .join("\n");
    }
    return "";
  }

  private extractImages(message: SDKUserMessage): PiImageContent[] {
    const content = message.message?.content;
    if (!Array.isArray(content)) return [];
    const images: PiImageContent[] = [];
    for (const block of content) {
      if (typeof block !== "object" || block === null) continue;
      const b = block as {
        type?: string;
        source?: { type?: string; media_type?: string; data?: string };
      };
      if (b.type === "image" && b.source?.type === "base64" && b.source.data) {
        images.push({
          type: "image",
          data: b.source.data,
          mimeType: b.source.media_type || "image/png",
        });
      }
    }
    return images;
  }

  private async findPiLaunchTarget(): Promise<PiLaunchTarget | null> {
    const explicitPath = // An instance path beats ambient PI_EXECUTABLE.
      this.configuredPath ?? process.env.PI_EXECUTABLE ?? process.env.PI_PATH;
    if (explicitPath) {
      return resolvePiLaunchTarget(explicitPath);
    }
    const commonPaths = [
      join(homedir(), ".local", "bin", "pi"),
      "/usr/local/bin/pi",
      join(homedir(), "bin", "pi"),
      join(homedir(), ".bun", "bin", "pi"),
    ];
    for (const path of commonPaths) {
      const target = resolvePiLaunchTarget(path);
      if (target) return target;
    }
    try {
      const { stdout } = await execAsync(whichCommand("pi"), {
        encoding: "utf-8",
      });
      return selectPiLaunchTarget(stdout);
    } catch {
      // Not in PATH.
    }
    return null;
  }

  private async getPiTerminalEvent(
    piTarget: PiLaunchTarget,
  ): Promise<"agent_end" | "agent_settled" | null> {
    const cacheKey = `${piTarget.command}\0${piTarget.argsPrefix.join("\0")}`;
    const cached = this.cachedTerminalEvents.get(cacheKey);
    if (cached) return cached;
    try {
      const { stdout } = await execFileAsync(
        piTarget.command,
        buildPiLaunchArgs(piTarget, ["--version"]),
        {
          encoding: "utf-8",
          env: stripYaControlPlaneCredentials(process.env),
        },
      );
      const usesAgentSettled = piVersionUsesAgentSettled(stdout);
      if (usesAgentSettled === null) return null;
      const terminalEvent = usesAgentSettled ? "agent_settled" : "agent_end";
      this.cachedTerminalEvents.set(cacheKey, terminalEvent);
      return terminalEvent;
    } catch (error) {
      getLogger().debug(
        { error, piPath: piTarget.sourcePath },
        "pi: version probe failed",
      );
      return null;
    }
  }
}

/** Default pi provider instance. */
export const piProvider = new PiProvider();
