import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  parseNativeSessionId,
  type EffortLevel,
  type ModelInfo,
  type ModelCatalogStatus,
  type ProviderSubscriptionUsage,
  type SlashCommand,
} from "@yep-anywhere/shared";
import { MessageQueue, type QueuedSDKUserMessage } from "../messageQueue.js";
import type {
  ProviderCommandResult,
  SDKMessage,
  UserMessage,
} from "../types.js";
import type {
  AgentProvider,
  AgentSession,
  AuthStatus,
  StartSessionOptions,
} from "./types.js";
import { startAgentSelfSession } from "./agent-self.js";
import { nativeStorageScope } from "./native-storage-scope.js";
import { getLogger } from "../../logging/logger.js";
import {
  fallbackModelCatalog,
  liveModelCatalog,
  modelCatalogError,
} from "./model-catalog-status.js";
import { ownAntigravitySession } from "./antigravity-owners.js";
import {
  AntigravityOpenStalled,
  AntigravityRuntime,
  antigravityRoutedHomeDir,
  antigravityRoutedSessionsDir,
  antigravityRuntimeStoreDir,
  antigravitySessionsDir,
  explicitAntigravitySessionsDir,
  findAntigravityRuntime,
  pinAntigravityLaunchToScope,
  resolveAntigravityRuntime,
  type AntigravityUpdate,
} from "./antigravity-runtime.js";
import { AntigravityOutput } from "./antigravity-output.js";
import { AntigravitySessionConfig } from "./antigravity-session-config.js";
import {
  type AntigravityHeld,
  openAntigravitySession,
  prepareAntigravityLaunch,
} from "./antigravity-session-launch.js";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  buildAntigravityModels,
} from "./antigravity-models.js";
import {
  AntigravitySplitSampler,
  antigravitySplitCheck,
} from "./antigravity-live-advance.js";
import type { AntigravityLiveProjection } from "./antigravity-live-projection.js";
import {
  AntigravityTranscript,
  antigravityCommandsChanged,
} from "./antigravity-transcript.js";
import { AntigravityVersionError } from "./antigravity-version.js";
import { validateAntigravityResumeSource } from "./antigravity-resume.js";
import { AntigravityBackground } from "./antigravity-background.js";
import { AntigravityCommandOutput } from "./antigravity-command-output.js";
import {
  canProbeAntigravityUsage,
  normalizeAntigravityUsage,
  probeAntigravityUsage,
} from "./antigravity-usage.js";
import {
  AntigravityTokenLedger,
  AntigravityUsageEstimator,
} from "./antigravity-usage-estimate.js";
import * as compaction from "./antigravity-compaction.js";
import { AntigravityContextMeter } from "./antigravity-context-usage.js";
import {
  handleAntigravityElicitation,
  handleAntigravityPermission,
} from "./antigravity-elicitation.js";
import { AntigravityModeControl } from "./antigravity-permission-mode.js";
import { AntigravitySubagentTracker } from "./antigravity-subagent-tracker.js";
import type { AntigravityAskQuestionOutcome } from "../../sessions/antigravity-ask-question.js";
import { publishUnloggedAntigravityTurnErrors } from "../../sessions/antigravity-db-errors.js";
import { readAntigravityMetadata } from "../../sessions/antigravity-metadata.js";
import type {
  AntigravityTranscriptPosition,
  AntigravityTurnScope,
} from "../../sessions/antigravity-subagent-links.js";

type Steer = (message: UserMessage) => boolean;
interface AntigravityControls {
  id?: string;
  steer?: Steer;
  commands: SlashCommand[];
  models?: ModelInfo[];
  compact?: (argument: string) => Promise<ProviderCommandResult>;
  setModel?: (model?: string) => Promise<void>;
  setEffort?: (effort?: EffortLevel) => Promise<void>;
  inputHeld?: boolean;
  onInputHoldChanged?: () => void;
  reconcileSubagents?: (options?: { silent?: boolean }) => void;
  /** From Stop until the cancelled prompts return, nothing is steered in. */
  stopping?: boolean;
  /** Counts Stops: one during a staged input's start cancels it unsent. */
  interrupts?: number;
  onInterrupt?: () => void;
  onConsumerIdle?: () => void;
}

/**
 * Session updates about state, not work: `agy` writes no log record for
 * them (a title arrives as `session_info_update` after a turn).
 */
const PASSIVE_STATE_UPDATES = new Set([
  "usage_update",
  "available_commands_update",
  "current_mode_update",
  "config_option_update",
  "session_info_update",
]);

function antigravityPromptText(message: QueuedSDKUserMessage): string {
  const { content } = message.message;
  if (typeof content === "string") return content;
  return content
    .map((block) => {
      if (block.type !== "text")
        throw new Error(
          "The experimental Antigravity provider accepts text and file references only",
        );
      return block.text;
    })
    .join("\n");
}

export class AntigravityProvider implements AgentProvider {
  readonly name = "antigravity" as const;
  readonly displayName = "Antigravity";
  readonly supportsNativeResumeSource = true;
  readonly supportsPermissionMode = true;
  readonly supportsThinkingToggle = true;
  readonly supportsSlashCommands = true;
  readonly supportsSteering = true;
  private catalog?: {
    at: number;
    cacheKey: string;
    models: ModelInfo[];
    error?: string;
    unsupportedVersion?: boolean;
    stalled?: boolean;
  };
  private catalogRead?: Promise<ModelInfo[]>;
  private catalogStatus: ModelCatalogStatus | undefined;
  private readonly usageEstimator = new AntigravityUsageEstimator(
    new AntigravityTokenLedger(() =>
      join(dirname(antigravitySessionsDir()), "brain"),
    ),
  );
  private usageRead?: {
    command: string;
    result: ReturnType<typeof probeAntigravityUsage>;
  };

  async isInstalled(): Promise<boolean> {
    return (await findAntigravityRuntime()) !== null;
  }
  async isAuthenticated(): Promise<boolean> {
    return (await this.getAuthStatus()).authenticated;
  }
  async getAuthStatus(): Promise<AuthStatus> {
    if (!(await this.isInstalled()))
      return { installed: false, authenticated: false, enabled: false };
    await this.getAvailableModels();
    // An agy below the floor is not a usable runtime; its refusal, naming
    // both versions and the update path, is the catalog error.
    if (this.catalog?.unsupportedVersion)
      return {
        installed: false,
        authenticated: false,
        enabled: false,
        unavailableReason: this.catalog.error,
      };
    // A backend that did not answer says nothing about the login, so it must
    // not refuse a launch, which makes its own attempts.
    const authenticated = !this.catalog?.error || !!this.catalog.stalled;
    return { installed: true, authenticated, enabled: authenticated };
  }
  getModelCatalogStatus(): ModelCatalogStatus | undefined {
    return this.catalogStatus;
  }

  /**
   * Identifies the `agy` that status and models describe. `agy update`
   * replaces that file, which changes the key, so neither this provider nor
   * the providers route keeps serving a refusal for the version it replaced.
   */
  getModelCatalogCacheKey(): string {
    const command = resolveAntigravityRuntime()?.command;
    if (!command) return "none";
    const explicit = explicitAntigravitySessionsDir() ?? "";
    try {
      const { ino, size, mtimeMs, ctimeMs } = statSync(command);
      return JSON.stringify([command, explicit, ino, size, mtimeMs, ctimeMs]);
    } catch {
      return JSON.stringify([command, explicit]);
    }
  }

  async getSubscriptionUsage(
    models: readonly ModelInfo[],
  ): Promise<ProviderSubscriptionUsage | null> {
    if (!canProbeAntigravityUsage()) return null;
    const runtime = await findAntigravityRuntime();
    if (runtime?.args.length !== 1) return null;

    this.usageEstimator.prepare();
    if (!this.usageRead) {
      this.usageRead = {
        command: runtime.command,
        result: probeAntigravityUsage(runtime.command)
          .catch(() => null)
          .finally(() => {
            this.usageRead = undefined;
          }),
      };
    }
    if (this.usageRead.command !== runtime.command) return null;
    return normalizeAntigravityUsage(await this.usageRead.result, models);
  }

  async estimateSubscriptionUsage(
    observed: ProviderSubscriptionUsage,
  ): Promise<ProviderSubscriptionUsage | null> {
    if (!canProbeAntigravityUsage()) return null;
    return this.usageEstimator.estimate(observed);
  }

  async getNewSessionNamespace(
    _cwd?: string,
    _sandbox?: unknown,
    options?: { routed?: boolean },
  ) {
    const dir = options?.routed
      ? antigravityRoutedSessionsDir()
      : antigravitySessionsDir();
    if (!dir)
      throw new Error("Antigravity routed profile directory is unavailable");
    return {
      family: "antigravity" as const,
      storageScope: await nativeStorageScope(dir),
    };
  }

  private async resolveLaunchNamespace(options: StartSessionOptions) {
    if (!options.routerLaunch) return this.getNewSessionNamespace();
    const profileDir =
      options.routerLaunch.profileDir ?? antigravityRoutedHomeDir();
    if (!profileDir)
      throw new Error("Antigravity routed profile directory is unavailable");
    return {
      family: "antigravity" as const,
      storageScope: await nativeStorageScope(
        resolve(profileDir, "antigravity-cli", "conversations"),
      ),
    };
  }

  async getAvailableModels(options?: {
    forceRefresh?: boolean;
  }): Promise<ModelInfo[]> {
    // Join a read in progress first, so status and models read in the same
    // refresh describe the same runtime.
    if (this.catalogRead !== undefined) return this.catalogRead;
    if (
      !options?.forceRefresh &&
      this.catalog &&
      Date.now() - this.catalog.at < 60_000 &&
      this.catalog.cacheKey === this.getModelCatalogCacheKey()
    )
      return this.catalog.models;
    this.catalogRead = this.readModels();
    try {
      return await this.catalogRead;
    } finally {
      this.catalogRead = undefined;
    }
  }

  private async readModels(): Promise<ModelInfo[]> {
    // Taken before the probe, so a replacement during it is read again.
    const cacheKey = this.getModelCatalogCacheKey();
    const runtime = new AntigravityRuntime();
    const cwd = await mkdtemp(join(tmpdir(), "ya-antigravity-models-"));
    let sessionId: string | undefined;
    let probeSessionsDir: string | undefined;
    let models: ModelInfo[] = [ANTIGRAVITY_DEFAULT_MODEL];
    let error: string | undefined;
    let unsupportedVersion = false;
    let stalled = false;
    try {
      const command = await findAntigravityRuntime();
      if (!command)
        throw new Error("Install Google's Antigravity CLI (agy) first");
      const explicit = explicitAntigravitySessionsDir();
      probeSessionsDir = explicit ?? antigravityRuntimeStoreDir(command);
      let probeArgs = command.args;
      let probeEnv: Record<string, string | undefined> | undefined;
      if (explicit) {
        const pinned = pinAntigravityLaunchToScope(command, explicit);
        if (!pinned)
          throw new Error(
            `ANTIGRAVITY_SESSIONS_DIR must end in antigravity-cli/conversations: ${explicit}`,
          );
        probeArgs = pinned.args;
        probeEnv = pinned.env;
      }
      await runtime.connect(command.command, cwd, probeArgs, probeEnv);
      const setup = await runtime.openSession("session/new", {
        cwd,
        mcpServers: [],
      });
      sessionId = setup.sessionId;
      if (!sessionId)
        throw new Error("Antigravity did not return a session ID");
      models = buildAntigravityModels(setup);
      this.catalogStatus = liveModelCatalog();
    } catch (cause) {
      unsupportedVersion = cause instanceof AntigravityVersionError;
      stalled = cause instanceof AntigravityOpenStalled;
      error = modelCatalogError(cause);
      this.catalogStatus = fallbackModelCatalog(error);
    } finally {
      let closed = false;
      try {
        await runtime.close();
        closed = true;
      } catch (closeError) {
        getLogger().warn(
          { err: closeError },
          "Failed to close Antigravity model-probe runtime",
        );
      }
      // Reclaim only our blank native probe, after the owning child has exited.
      if (
        closed &&
        sessionId &&
        probeSessionsDir &&
        /^[0-9a-f-]{36}$/i.test(sessionId)
      ) {
        try {
          const sessionsDir = probeSessionsDir;
          const base = join(sessionsDir, sessionId);
          const metadata = await readAntigravityMetadata(
            sessionsDir,
            sessionId,
          ).catch(() => null);
          const probeCwd = await realpath(cwd).catch(() => cwd);
          if (
            metadata &&
            (metadata.cwd === cwd ||
              (await realpath(metadata.cwd).catch(() => null)) === probeCwd)
          ) {
            await rm(join(dirname(sessionsDir), "brain", sessionId), {
              recursive: true,
              force: true,
            });
            for (const suffix of [".db", ".db-wal", ".db-shm", ".db-journal"])
              await rm(`${base}${suffix}`, { force: true });
          }
        } catch (cleanupError) {
          getLogger().warn(
            { err: cleanupError, sessionId },
            "Failed to clean up Antigravity model-probe artifacts",
          );
        }
      }
      try {
        await rm(cwd, { recursive: true, force: true });
      } catch (cleanupError) {
        getLogger().warn(
          { err: cleanupError, cwd },
          "Failed to clean up Antigravity model-probe temp directory",
        );
      }
    }
    this.catalog = {
      at: Date.now(),
      cacheKey,
      models,
      error,
      unsupportedVersion,
      stalled,
    };
    return models;
  }

  async startSession(options: StartSessionOptions): Promise<AgentSession> {
    if (options.agentApi && this.supportsSteering)
      return startAgentSelfSession(this.name, options, (resolved) =>
        this.startSessionInternal(resolved),
      );
    return this.startSessionInternal(options);
  }

  private async startSessionInternal(
    options: StartSessionOptions,
  ): Promise<AgentSession> {
    if (options.sessionSandbox)
      throw new Error("Antigravity supports ordinary local sessions only");
    if (options.nativeResumeSource) {
      await validateAntigravityResumeSource(
        options,
        await this.resolveLaunchNamespace(options),
      );
    }
    const controls: AntigravityControls = { commands: [] };
    const held: AntigravityHeld = {};
    const queue = Object.assign(new MessageQueue(), {
      setConfigurationInputHeld(held: boolean) {
        controls.inputHeld = held;
        controls.onInputHoldChanged?.();
      },
      // The one point where approvals held at a turn's or command's end are
      // put to the user: Process is idle and will show them.
      onConsumerIdle() {
        controls.onConsumerIdle?.();
      },
    });
    if (options.initialMessage) queue.push(options.initialMessage);
    const runtime = new AntigravityRuntime();
    const controller = new AbortController();
    const background = new AntigravityBackground(
      options.onProviderRetentionChange,
    );
    let resolveReady!: () => void;
    let rejectReady!: (error: Error) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    void ready.catch(() => undefined);
    const supportsThinking = this.supportsThinkingToggle;
    return {
      queue,
      iterator: this.run(
        runtime,
        queue,
        options,
        controller.signal,
        background,
        controls,
        resolveReady,
        rejectReady,
        held,
      ),
      ...(this.supportsSteering
        ? {
            steer: async (message: UserMessage) =>
              controls.steer?.(message) ?? false,
            steerConsumptionReported: true,
          }
        : {}),
      supportedModels: async () =>
        options.routerLaunch?.models?.length
          ? options.routerLaunch.models
          : (controls.models ?? this.getAvailableModels()),
      setModel: async (model?: string) => {
        await ready;
        if (!controls.setModel)
          throw new Error("Antigravity session cannot change models");
        await controls.setModel(model);
      },
      ...(supportsThinking
        ? {
            effortUpdatesActiveTurn: true,
            setEffort: async (effort?: EffortLevel) => {
              await ready;
              if (!controls.setEffort)
                throw new Error(
                  "Antigravity session does not support live effort changes",
                );
              await controls.setEffort(effort);
            },
          }
        : {}),
      supportedCommands: async () => controls.commands,
      runProviderCommand: async (command, argument = "") =>
        command === "compact" && controls.compact
          ? controls.compact(argument)
          : { handled: false },
      getProviderRetention: (read) => {
        if (read?.reconcile !== false)
          controls.reconcileSubagents?.({ silent: true });
        return background.snapshot();
      },
      retentionReadReconciles: true,
      abort: async () => {
        controller.abort();
        try {
          await runtime.close();
        } finally {
          await held.bridge?.close();
        }
      },
      interrupt: async () => {
        if (!controls.id || !runtime.alive) return false;
        controls.interrupts = (controls.interrupts ?? 0) + 1;
        controls.onInterrupt?.();
        // A follow-up sent now falls back to the queue: agy refuses a
        // prompt while it is cancelling the current one.
        if (controls.steer) controls.stopping = true;
        runtime.cancel(controls.id);
        return true;
      },
      get pid() {
        return runtime.pid;
      },
      isProcessAlive: () => runtime.ownsProcessTree,
    };
  }

  private async *run(
    runtime: AntigravityRuntime,
    queue: MessageQueue,
    options: StartSessionOptions,
    signal: AbortSignal,
    background: AntigravityBackground,
    controls: AntigravityControls,
    resolveReady: () => void,
    rejectReady: (error: Error) => void,
    held: AntigravityHeld,
  ): AsyncIterableIterator<SDKMessage> {
    let settledReady = false;
    const markReady = () => {
      if (settledReady) return;
      settledReady = true;
      resolveReady();
    };
    const failReady = (error: unknown) => {
      if (settledReady) return;
      settledReady = true;
      rejectReady(
        error instanceof Error ? error : new Error(String(error ?? "closed")),
      );
    };
    const input = queue[Symbol.asyncIterator]();
    let liveWindow: AntigravityLiveProjection | undefined;
    let subagents: AntigravitySubagentTracker | undefined;
    let unobserveSummaries: (() => void) | undefined;
    const output = new AntigravityOutput();
    const { changed } = output;
    const stop = () => {
      background.stopWatchingCommandOutput();
      void input.return?.();
      changed();
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      if (signal.aborted) return;
      const command = await findAntigravityRuntime();
      if (!command)
        throw new Error(
          "Install Google's Antigravity CLI (agy) and sign in with it first",
        );
      const launch = await prepareAntigravityLaunch(command, options, held);
      const { namespace } = launch;
      const askQuestionOutcomes = new Map<
        string,
        AntigravityAskQuestionOutcome
      >();
      runtime.onPermission = (params, requestSignal) =>
        handleAntigravityPermission(params, options, signal, requestSignal);
      runtime.onElicitation = (params, requestSignal) =>
        handleAntigravityElicitation(
          params,
          options,
          signal,
          requestSignal,
          (toolCallId, outcome) => {
            askQuestionOutcomes.set(toolCallId, outcome);
            while (askQuestionOutcomes.size > 64) {
              askQuestionOutcomes.delete(
                askQuestionOutcomes.keys().next().value!,
              );
            }
          },
        );
      // agy offers no bypass mode; that session's server skips permissions.
      const skipPermissions = options.permissionMode === "bypassPermissions";
      await runtime.connect(
        command.command,
        options.cwd,
        [
          ...launch.args,
          ...(skipPermissions ? ["--dangerously-skip-permissions"] : []),
        ],
        launch.env,
      );
      if (options.agentApiInstructions && !runtime.canAppendSystemPrompt)
        throw new Error(
          "This agy runtime does not support native Agent API instructions",
        );
      const observeCommands = (update: AntigravityUpdate) => {
        if (
          update.sessionUpdate !== "available_commands_update" ||
          !Array.isArray(update.availableCommands)
        )
          return false;
        const commands = update.availableCommands
          .slice(0, 128)
          .filter((command) => typeof command?.name === "string")
          .map(({ name, description, input }) => ({
            name: name.slice(0, 128),
            description:
              typeof description === "string" ? description.slice(0, 1000) : "",
            argumentHint:
              typeof input?.hint === "string"
                ? input.hint.slice(0, 500)
                : undefined,
          }));
        if (JSON.stringify(commands) === JSON.stringify(controls.commands))
          return false;
        controls.commands = commands;
        return true;
      };
      runtime.onUpdate = observeCommands;
      const opened = await openAntigravitySession(
        runtime,
        namespace.storageScope,
        options,
        signal,
      );
      if (!opened) return;
      // Watched only now: opening may replace a stalled process.
      void runtime.closed.then(() => {
        // agy is gone: release its port now, not when the consumer next reads.
        void held.bridge?.close();
        stop();
      });
      const { setup, boundary } = opened;
      // A failed resume is terminal; never create a fresh native conversation.
      const id = parseNativeSessionId(
        options.resumeSessionId || setup.sessionId,
      );
      held.owner ??= ownAntigravitySession(
        namespace.storageScope,
        id,
        options.nativeOwnerHost,
      );
      controls.id = id;
      if (!signal.aborted)
        background.watchCommandOutput(
          new AntigravityCommandOutput(namespace.storageScope, id),
        );
      controls.models = buildAntigravityModels(setup);
      const config = new AntigravitySessionConfig(
        runtime,
        id,
        setup,
        controls.models,
        options.routerLaunch?.models,
        changed,
      );
      const inputHeld = () => controls.inputHeld || config.pending;
      controls.onInputHoldChanged = changed;
      controls.onInterrupt = changed;
      // After the current call stack, so the approval opens once Process
      // has finished its idle transition.
      controls.onConsumerIdle = () => queueMicrotask(() => runtime.turnEnded());
      await config.selectModel(options.model, true);
      await config.selectThinking(options.thinking, options.effort, false);
      controls.setModel = (model) =>
        config.serialize(() => config.selectModel(model, false));
      if (config.offersModels) {
        controls.setEffort = (effort) =>
          config.serialize(() =>
            config.selectThinking(undefined, effort, true),
          );
      }
      const modes = new AntigravityModeControl(runtime, id, setup);
      await modes.launch(options.permissionMode);
      // Rows leave memory only past the soft budget, at a proven split
      // point; a log YA cannot read proves none, and the cap bounds them.
      const live = held.owner.open(
        boundary,
        antigravitySplitCheck(namespace.storageScope, id),
        opened.earlier,
        options.markOutputDelivery,
      );
      liveWindow = live;
      const sampler = new AntigravitySplitSampler(namespace.storageScope, id);
      sampler.prepare();
      // The log as the resume left it, for telling another writer's appends.
      sampler.settle();
      markReady();
      yield {
        type: "system",
        subtype: "init",
        session_id: id,
        cwd: options.cwd,
        model: config.model,
        slash_command_inventory: controls.commands,
      };
      const publish = (
        converted: SDKMessage,
        attributionModel = config.model,
      ) => {
        if (
          converted.type === "assistant" &&
          converted.message &&
          attributionModel
        ) {
          converted.message.model = attributionModel;
          converted._selectedProviderModel = config.model;
        }
        // A block still streaming stays marked, so a client that reads it
        // keeps following its stream; its commit replaces it.
        live.record(converted);
        output.push(converted);
      };
      let foregroundUpdate: ((update: AntigravityUpdate) => void) | undefined;
      let passiveTranscript: AntigravityTranscript | undefined;
      const contextMeter = new AntigravityContextMeter(id);
      let compacting = false;
      subagents = new AntigravitySubagentTracker({
        sessionId: id,
        storageScope: namespace.storageScope,
        signal,
        background,
        isInTurn: () => !!foregroundUpdate,
        isCompacting: () => compacting,
        publish,
        onProviderRetentionChange: options.onProviderRetentionChange,
      });
      await subagents.initialize(Boolean(options.resumeSessionId));
      controls.reconcileSubagents = (opts) => {
        void subagents?.reconcile({ ...opts, root: true });
      };
      unobserveSummaries = options.observeAntigravitySummaries?.(
        namespace.storageScope,
        () => {
          if (
            signal.aborted ||
            !runtime.alive ||
            !background.needsSummaryObservation()
          )
            return;
          void subagents?.reconcile({ root: true });
        },
      );
      if (
        unobserveSummaries &&
        (await subagents.supportsRootSettlement()) !== false
      )
        background.trackRoot();
      controls.compact = async (argument) => {
        if (compacting || foregroundUpdate || inputHeld())
          return {
            handled: true,
            error: "Wait for the active Antigravity turn or queue compaction",
          };
        if (!controls.commands.some((command) => command.name === "compact"))
          return {
            handled: true,
            error: "This Antigravity session does not advertise compaction",
          };
        // agy answers instructions after its checkpoint: run it as a turn.
        if (argument) return { handled: false };
        compacting = true;
        sampler.unsettle();
        // agy's reply after its checkpoint streams as passive output.
        passiveTranscript = undefined;
        try {
          const result = await compaction.compactAntigravity(
            runtime,
            namespace.storageScope,
            id,
            argument,
          );
          if (result.completion === "completed") {
            // Settled: the command itself completes, no turn result follows.
            publish({
              type: "system",
              subtype: "compact_boundary",
              compact_settled: true,
              uuid: randomUUID(),
              session_id: id,
            });
            await subagents?.onCompacted();
          }
          return result;
        } finally {
          compacting = false;
          sampler.settle();
          runtime.endingTurn();
          void subagents?.reconcile({ root: true });
          changed();
        }
      };
      runtime.onUpdate = (update, updateSessionId) => {
        if (
          updateSessionId !== id ||
          update.sessionUpdate === "user_message_chunk"
        )
          return;
        if (config.observe(update)) return;
        modes.observe(update);
        if (contextMeter.observe(update, config.model, output.queued)) {
          const snapshot = contextMeter.snapshot();
          if (snapshot) live.recordContextUsage(snapshot);
          changed();
        }
        if (observeCommands(update))
          publish(antigravityCommandsChanged(id, controls.commands));
        background.observe(update, !!foregroundUpdate || compacting);
        if (foregroundUpdate) {
          foregroundUpdate(update);
        } else {
          // A detached wake, or agy's reply after a compaction checkpoint, has
          // no prompt result in ACP. Publish each received snapshot without
          // inventing a foreground turn or completion.
          // Detached work (a wake) writes the log: not another writer.
          if (!PASSIVE_STATE_UPDATES.has(update.sessionUpdate))
            sampler.unsettle();
          passiveTranscript ??= new AntigravityTranscript(
            id,
            `${id}:${randomUUID()}`,
            askQuestionOutcomes,
          );
          const passiveOut = passiveTranscript.accept(update);
          for (const { _isStreaming: _partial, ...converted } of passiveOut)
            publish({ ...converted, _passiveProviderUpdate: true });
          if (
            update.sessionUpdate === "tool_call_update" &&
            update.status === "completed" &&
            update.toolCallId
          ) {
            subagents?.resolveCall(
              passiveTranscript,
              update.toolCallId,
              config.model,
              false,
              passiveOut,
              undefined,
            );
          }
          void subagents?.reconcile({
            inTurn: false,
            root: update.sessionUpdate === "usage_update",
          });
        }
      };
      const stopped = () => signal.aborted || !runtime.alive;
      const blocked = () => compacting || inputHeld();
      let firstPrompt = !options.resumeSessionId;
      while (!stopped()) {
        let nextInput: Awaited<ReturnType<typeof input.next>> | undefined;
        let inputError: unknown;
        void input.next().then(
          (result) => {
            nextInput = result;
            changed();
          },
          (error) => {
            inputError = error;
            changed();
          },
        );
        yield* output.until(stopped, () => {
          if (inputError) throw inputError;
          return !!nextInput && !blocked();
        });
        if (signal.aborted || nextInput?.done || !nextInput) break;
        const message = nextInput.value;
        passiveTranscript = undefined;
        const uuid = message.uuid || randomUUID();
        const text = antigravityPromptText(message);
        const interrupts = controls.interrupts;
        const promptStartedAt = new Date();
        let initialStartPosition = await subagents.readStartPosition();
        // A hold or a command that arrived during the read is waited out,
        // under the same Stop, and the position read again.
        const cancelled = () => stopped() || controls.interrupts !== interrupts;
        while (blocked() && !cancelled()) {
          yield* output.until(() => cancelled() || !blocked());
          // Stopped, aborted or gone: leave without reading again.
          if (!cancelled())
            initialStartPosition = await subagents.readStartPosition();
        }
        if (signal.aborted) break;
        // Stopped before it was sent: the input is cancelled, never sent.
        if (controls.interrupts !== interrupts) {
          yield { type: "result", session_id: id };
          continue;
        }
        const transcript = new AntigravityTranscript(
          id,
          `${id}:${uuid}`,
          askQuestionOutcomes,
        );
        const checkpoint = compaction.watchCheckpoint(text, namespace, id);
        let activePromptScope: AntigravityTurnScope | undefined;
        let activePromptCallIds = new Set<string>();
        const turnPromptScopes: AntigravityTurnScope[] = [];
        const verifiedOnProgress = new Set<AntigravityTurnScope>();
        const callScopes = new Map<
          string,
          { scope: AntigravityTurnScope | undefined; callIds: Set<string> }
        >();
        const creatingSession = firstPrompt;
        firstPrompt = false;
        let observedOriginal = false;
        const acknowledgeOriginal = () => {
          if (observedOriginal || signal.aborted) return;
          observedOriginal = true;
          options.onNativeInputConsumed?.(id, uuid);
        };
        let activeTurnModel = config.model;
        foregroundUpdate = (update) => {
          // A new session's log exists once its first turn has output.
          sampler.prepare();
          // A new owner has no earlier turn that could produce this output.
          // Confirm startup on native progress so the first turn can be steered.
          // `agy` titles a new conversation from its prompt about a second in,
          // long before a slow model's first output.
          if (
            creatingSession &&
            ((update.sessionUpdate === "session_info_update" &&
              !!update.title?.trim()) ||
              update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk" ||
              update.sessionUpdate === "tool_call")
          )
            acknowledgeOriginal();
          // Verify and advance the prompt's USER_INPUT anchor on first native
          // progress (even on ordinary prompts with no subagent calls and >4 MiB
          // of subsequent turn output) so later turns never drift off the tail.
          if (
            activePromptScope &&
            activePromptScope.verifiedUserStep === undefined &&
            !verifiedOnProgress.has(activePromptScope) &&
            (update.sessionUpdate === "agent_message_chunk" ||
              update.sessionUpdate === "agent_thought_chunk" ||
              update.sessionUpdate === "tool_call")
          ) {
            verifiedOnProgress.add(activePromptScope);
            subagents?.schedulePromptAnchorVerification(activePromptScope);
          }
          const emitted = transcript.accept(update);
          for (const converted of emitted) publish(converted, activeTurnModel);
          checkpoint?.observe(publish);
          if (
            update.toolCallId &&
            transcript.getSubagentCall(update.toolCallId) &&
            !callScopes.has(update.toolCallId)
          ) {
            activePromptCallIds.add(update.toolCallId);
            callScopes.set(update.toolCallId, {
              scope: activePromptScope,
              callIds: activePromptCallIds,
            });
          }
          if (
            update.sessionUpdate === "tool_call_update" &&
            update.status === "completed" &&
            update.toolCallId
          ) {
            const binding = callScopes.get(update.toolCallId);
            subagents?.resolveCall(
              transcript,
              update.toolCallId,
              activeTurnModel,
              true,
              emitted,
              binding?.scope ?? activePromptScope,
              binding?.callIds,
            );
          }
          changed();
        };
        let pending = 0;
        let failure: unknown;
        let usage: unknown;
        const prompt = (
          promptText: string,
          inputId: string,
          steer?: UserMessage,
          promptStartPosition?: AntigravityTranscriptPosition,
        ) => {
          if (steer) {
            const previous = transcript.close();
            if (previous) publish(previous, activeTurnModel);
            activeTurnModel = config.model;
            transcript.resetTrailingAssistantText();
          }
          const inputTimestamp = new Date().toISOString();
          activePromptScope = subagents?.beginPrompt(
            promptText,
            promptStartPosition,
            { inputId, timestamp: inputTimestamp },
          );
          if (activePromptScope) turnPromptScopes.push(activePromptScope);
          activePromptCallIds = new Set<string>();
          const seq = live.seq;
          publish({
            type: "user",
            uuid: inputId,
            session_id: id,
            timestamp: inputTimestamp,
            message: { role: "user", content: promptText },
          });
          // A turn's first prompt is sent only while idle: a split candidate.
          const candidate = !steer
            ? sampler.sample(
                seq,
                background.working ? undefined : runtime.lastActivityMs,
              )
            : undefined;
          if (candidate === "foreign") {
            live.foreignWrite();
            getLogger().warn(
              { event: "antigravity_foreign_write_while_owned", sessionId: id },
              "Another program wrote an Antigravity conversation YA owns; its split candidates were dropped",
            );
          } else if (candidate) live.addCandidate(candidate);
          pending++;
          void runtime
            .call<{ usage?: unknown; stopReason?: string }>(
              "session/prompt",
              { sessionId: id, prompt: [{ type: "text", text: promptText }] },
              0,
            )
            .then((response) => {
              usage = response?.usage ?? usage;
              if (!signal.aborted && response?.stopReason === "end_turn") {
                if (steer) {
                  options.onNativeInputConsumed?.(id, inputId);
                  queue.acknowledgeNativeSteer(steer);
                } else {
                  acknowledgeOriginal();
                }
              }
            })
            .catch((error) => {
              failure ??= error;
            })
            .finally(() => {
              if (--pending === 0) {
                controls.steer = undefined;
                controls.stopping = false;
              }
              changed();
            });
          changed();
        };
        const mode = await modes.prompt(
          message.mode ?? options.permissionMode ?? "default",
        );
        options.onPermissionModeApplied?.(mode);
        prompt(text, uuid, undefined, initialStartPosition);
        controls.steer = (input) => {
          if (
            signal.aborted ||
            !runtime.alive ||
            controls.stopping ||
            inputHeld() ||
            failure ||
            pending >= 8 ||
            input.images?.length ||
            input.documents?.length
          )
            return false;
          prompt(
            input.text,
            input.uuid ?? randomUUID(),
            input,
            subagents?.readStartPositionSync(),
          );
          return true;
        };
        yield* output.turn(
          () => pending > 0,
          () => transcript.streaming && background.working,
          () => {
            const reply = transcript.settle();
            if (reply) publish(reply, activeTurnModel);
          },
        );
        foregroundUpdate = undefined;
        await subagents.settleTurn(
          transcript,
          activeTurnModel,
          activePromptScope,
          callScopes,
          turnPromptScopes,
        );
        const endedWithAssistantText = transcript.endedWithAssistantText;
        await checkpoint?.settle(publish);
        yield* output.drain();
        background.foregroundSettled(failure ? undefined : promptStartedAt);
        await subagents.reconcile({ inTurn: false, root: true });
        const last = transcript.close();
        if (last) {
          publish(last, activeTurnModel);
          yield output.queued.shift()!;
        }
        if (!failure && !signal.aborted && controls.interrupts === interrupts) {
          await publishUnloggedAntigravityTurnErrors(
            namespace.storageScope,
            id,
            turnPromptScopes,
            live,
            publish,
            { requireTerminalStep: endedWithAssistantText },
          );
          yield* output.drain();
        }
        if (failure) throw failure;
        runtime.endingTurn();
        sampler.settle();
        yield {
          type: "result",
          session_id: id,
          usage,
          ...contextMeter.result(),
        };
      }
    } catch (error) {
      failReady(error);
      // The session is over, and its consumer may hold this error without
      // reading on: release the port before handing the error over.
      await held.bridge?.close().catch(() => {});
      if (!signal.aborted)
        yield {
          type: "error",
          error: error instanceof Error ? error.message : String(error),
        };
    } finally {
      liveWindow?.close();
      failReady(new Error("Antigravity session closed before initialization"));
      controls.steer = undefined;
      controls.compact = undefined;
      controls.setModel = undefined;
      controls.setEffort = undefined;
      controls.onInputHoldChanged = undefined;
      controls.onInterrupt = undefined;
      controls.onConsumerIdle = undefined;
      controls.reconcileSubagents = undefined;
      unobserveSummaries?.();
      subagents?.close();
      subagents = undefined;
      background.stopWatchingCommandOutput();
      background.clear();
      signal.removeEventListener("abort", stop);
      try {
        await input.return?.();
      } finally {
        try {
          await runtime.close();
        } finally {
          try {
            await held.bridge?.close();
          } finally {
            held.bridge = undefined;
            held.owner?.release();
          }
        }
      }
    }
  }
}

export const antigravityProvider = new AntigravityProvider();
