import { execFile } from "node:child_process";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  type Query,
  type Settings,
  query,
} from "@anthropic-ai/claude-agent-sdk";
import {
  DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES,
  DEFAULT_SUBAGENT_MAX_DEPTH,
  parseNativeSessionId,
  type ClaudeAdditionalModelSelection,
  type ModelCatalogStatus,
  type ModelInfo,
  type PromptCacheKeepaliveProviderInfo,
  type ProviderSubscriptionUsage,
  type SubagentMaxDepth,
} from "@yep-anywhere/shared";
import { getLogger } from "../../logging/logger.js";
import { claudeCwdProjectDirectory } from "../../projects/claude-project-directory.js";
import { startAgentSelfSession } from "./agent-self.js";
import {
  getClaudeAdditionalModelOptions,
  getClaudeModelCatalogCacheKey,
  projectClaudeAdditionalModels,
} from "./claude-additional-models.js";
import { withClaudeControlTimeout } from "./claude-control-liveness.js";
import {
  CLAUDE_LOGIN_ARGS,
  getClaudeLoginCommand,
  resolveClaudeLoginExecutable,
  resolveLocalClaudeCodeExecutable,
  resolvePathExecutableAsync,
} from "./claude-executable.js";
import { forkClaudeSession } from "./claude-fork.js";
import {
  type ClaudePromptCacheRefreshOptions,
  generateClaudeForkSummary,
  generateClaudeSideSessionRecap,
  refreshClaudePromptCache,
} from "./claude-helper-sessions.js";
import {
  CLAUDE_MODELS_FALLBACK,
  type ClaudeSdkModelInfo,
  claudeModelFamily,
  mapClaudeSdkModel,
  mergeClaudeModels,
  normalizeClaudeLaunchModel,
} from "./claude-model-catalog.js";
import { claudeNativeSourceEnvironment } from "./claude-native-source.js";
import {
  type ClaudeSessionHost,
  startClaudeSession,
} from "./claude-session.js";
import {
  DEFAULT_CLAUDE_PROVIDER_GENERATION_OPTIONS,
  getClaudeAutoCompactOverrideEnv,
} from "./claude-session-options.js";
import {
  type GatewayRoute,
  claudeSessionToolOptions,
} from "./claude-session-settings.js";
import {
  filterEnvForChildProcess,
  stripYaControlPlaneCredentials,
} from "./env-filter.js";
import {
  fallbackModelCatalog,
  modelCatalogError,
} from "./model-catalog-status.js";
import { nativeStorageScope } from "./native-storage-scope.js";
import { normalizeClaudeSubscriptionUsage } from "./provider-subscription-usage.js";
import { claudeRouterEnvironment } from "./router-transport.js";
import type {
  AgentProvider,
  AgentSession,
  AuthStatus,
  PromptCacheRefreshResult,
  ProviderForkOptions,
  ProviderForkResult,
  ProviderLoginLaunch,
  ProviderName,
  StartSessionOptions,
  SummaryGenerationRequest,
  SummaryGenerationResult,
} from "./types.js";
import {
  agentApiEnvironmentFor,
  agentServerEnvironmentFor,
  assertProviderForkSource,
} from "./types.js";

const execFileAsync = promisify(execFile);

/** Re-probe the live catalog after this long; aliases move between releases. */
const CLAUDE_MODEL_CACHE_TTL_MS = 60 * 60_000;

/**
 * Claude provider implementation using @anthropic-ai/claude-agent-sdk.
 *
 * This class wraps the SDK's query() function and provides:
 * - MessageQueue for queuing user messages
 * - AbortController for cancellation
 * - Tool approval callbacks
 */
export class ClaudeProvider implements AgentProvider {
  readonly name: ProviderName = "claude";
  readonly displayName: string = "Claude";
  readonly supportsNativeResumeSource = true;
  readonly supportsInlineImages = true;
  readonly acceptsChosenSessionId = true;
  readonly supportsPermissionMode = true;
  readonly supportsThinkingToggle: boolean = true;
  readonly supportsSlashCommands = true;
  readonly supportsSteering = true;
  readonly supportsSteerNow = true;
  readonly steering = {
    selection: "per-message" as const,
    modes: ["gentle", "immediate"] as const,
    defaultMode: "immediate" as const,
  };
  readonly supportsRecaps = true;
  // Intentionally false. Claude emits native away_summary recaps only in the
  // interactive TUI (entrypoint:cli), which writes them to the session JSONL
  // after idle; YA reads and shows those regardless of recap mode. YA drives
  // Claude via the TS SDK (entrypoint:sdk-ts), and there is no known way to
  // make an SDK/YA-owned session emit native recaps, so a "native" choice here
  // is a no-op (and would make fork/tailed wait a pointless native grace
  // window). Do not re-enable on the basis of seeing CLI recaps in the JSONL.
  readonly supportsNativeRecaps = false;
  readonly supportsNativePromptSuggestions: boolean = true;
  readonly supportsLaunchCompactPercentOverride: boolean = true;
  // Claude Code streams nothing until it has a prompt: the SDK emits its init
  // message when the first turn starts, so the session id only exists once YA
  // has delivered a message.
  readonly initializesOnFirstMessage = true;
  readonly promptCacheKeepalive?: PromptCacheKeepaliveProviderInfo = {
    supportsNoContextPollutionNudge: true,
    defaultMode: "auto" as const,
    defaultInactivityMinutes: DEFAULT_PROMPT_CACHE_KEEPALIVE_INACTIVITY_MINUTES,
  };
  private cachedModels: ModelInfo[] | null = null;
  private cachedModelsAt = 0;
  private modelCacheGeneration = 0;
  private probePromise: Promise<ModelInfo[]> | null = null;
  private cliAuthPromise: Promise<AuthStatus | null> | null = null;
  protected modelCatalogStatus: ModelCatalogStatus | undefined;
  private getAdditionalModelSelections: () =>
    | readonly ClaudeAdditionalModelSelection[]
    | undefined = () => [];
  private getConfiguredSubagentMaxDepth: () => SubagentMaxDepth = () =>
    DEFAULT_SUBAGENT_MAX_DEPTH;
  /** Calls this provider's methods at call time: see {@link ClaudeProviderHost}. */
  private readonly host: ClaudeSessionHost = {
    providerName: () => this.name,
    getEnv: (model) => this.getEnv(model),
    getSettings: (model, route) => this.getSettings(model, route),
    modelForClaudeCode: (model, route) => this.modelForClaudeCode(model, route),
    getDisallowedTools: (model, route) => this.getDisallowedTools(model, route),
    getHelperToolOptions: (model) => this.getHelperToolOptions(model),
    getSystemPrompt: (instructions) => this.getSystemPrompt(instructions),
    sessionEnvironment: (options) => this.sessionEnvironment(options),
    getAvailableModels: () => this.getAvailableModels(),
    normalizeSupportedModels: (models) => this.normalizeSupportedModels(models),
    refreshPromptCache: (options) => this.refreshPromptCache(options),
  };

  setSubagentMaxDepthGetter(getter: () => SubagentMaxDepth): void {
    this.getConfiguredSubagentMaxDepth = getter;
  }

  setAdditionalModelsGetter(
    getter: () => readonly ClaudeAdditionalModelSelection[] | undefined,
  ): void {
    this.getAdditionalModelSelections = getter;
  }

  getAdditionalModelOptions(): ModelInfo[] {
    return getClaudeAdditionalModelOptions();
  }

  getModelCatalogCacheKey(): string {
    return getClaudeModelCatalogCacheKey(this.getAdditionalModelSelections());
  }

  resolveLaunchModel(model: string | undefined): string | undefined {
    const resolved = this.cachedModels?.find(
      (entry) => entry.id === model,
    )?.resolvedModel;
    // "[1m]" selects a context window, not a different model; drop it so the
    // id matches the one the provider records on each response.
    return resolved?.replace(/\[[^\]]*\]$/u, "") || undefined;
  }

  protected invalidateModelCache(): void {
    this.cachedModels = null;
    this.probePromise = null;
    this.modelCacheGeneration += 1;
  }

  getModelCatalogStatus(): ModelCatalogStatus | undefined {
    return this.modelCatalogStatus;
  }

  /** Publish a live catalog unless a newer read has already started. */
  private acceptLiveModels(models: ModelInfo[], generation: number): void {
    if (generation !== this.modelCacheGeneration) return;
    this.cachedModels = models;
    this.cachedModelsAt = Date.now();
    this.modelCatalogStatus = {
      source: "live",
      fetchedAt: new Date(this.cachedModelsAt).toISOString(),
    };
  }

  private projectAdditionalModels(models: readonly ModelInfo[]): ModelInfo[] {
    return projectClaudeAdditionalModels(
      models,
      this.getAdditionalModelSelections(),
    );
  }

  /** Check whether the bundled or explicitly configured Claude runtime exists. */
  async isInstalled(): Promise<boolean> {
    return this.isClaudeCliInstalled();
  }

  async getNewSessionNamespace(
    cwd: string,
    sandbox?: Pick<
      import("../../session-sandbox.js").SessionSandboxRuntime,
      "transcriptDir"
    >,
  ) {
    if (sandbox)
      return {
        family: "claude" as const,
        storageScope: await nativeStorageScope(sandbox.transcriptDir),
      };
    const physicalCwd = await realpath(cwd);
    return {
      family: "claude" as const,
      storageScope: await nativeStorageScope(
        resolve(
          physicalCwd,
          process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
          "projects",
          claudeCwdProjectDirectory(physicalCwd),
        ),
      ),
    };
  }

  /**
   * Check if Claude is authenticated.
   * Returns true if ANTHROPIC_API_KEY is set or OAuth credentials exist.
   */
  async isAuthenticated(): Promise<boolean> {
    const authStatus = await this.getAuthStatus();
    return authStatus.authenticated;
  }

  /**
   * Get detailed authentication status.
   * Uses environment/API-key and local Claude credentials heuristics.
   * This is still only a local signal; upstream tokens can expire or be revoked.
   */
  async getAuthStatus(): Promise<AuthStatus> {
    const installed = await this.isClaudeCliInstalled();
    if (!installed) {
      return this.withLoginCommand({
        installed: false,
        authenticated: false,
        enabled: false,
      });
    }

    const apiKey = process.env.ANTHROPIC_API_KEY?.trim();
    if (apiKey) {
      return {
        installed: true,
        authenticated: true,
        enabled: true,
      };
    }

    const cliAuthStatus = await this.getCliAuthStatus();
    if (cliAuthStatus) {
      return this.withLoginCommand(cliAuthStatus);
    }

    const credentialsPath = join(homedir(), ".claude", ".credentials.json");
    try {
      const parsed = JSON.parse(await readFile(credentialsPath, "utf-8")) as {
        claudeAiOauth?: {
          accessToken?: string;
          refreshToken?: string;
          expiresAt?: number;
        };
      };

      const oauth = parsed.claudeAiOauth;
      const hasTokens = Boolean(oauth?.accessToken || oauth?.refreshToken);
      if (!hasTokens) {
        return this.withLoginCommand({
          installed: true,
          authenticated: false,
          enabled: false,
        });
      }

      const expiresAt =
        typeof oauth?.expiresAt === "number"
          ? new Date(oauth.expiresAt)
          : undefined;
      const authenticated =
        !expiresAt || expiresAt >= new Date() || Boolean(oauth?.refreshToken);

      return this.withLoginCommand({
        installed: true,
        authenticated,
        enabled: authenticated,
        expiresAt,
      });
    } catch {
      return this.withLoginCommand({
        installed: true,
        authenticated: false,
        enabled: false,
      });
    }
  }

  async getLoginLaunch(): Promise<ProviderLoginLaunch | null> {
    // Gateway and Ollama variants authenticate through their own services.
    if (this.name !== "claude") return null;
    const executable = await resolveClaudeLoginExecutable();
    if (!executable) return null;
    return {
      executable,
      env: stripYaControlPlaneCredentials(process.env),
      // Without a terminal the CLI prints its sign-in link and waits for the
      // code the authorization page shows, read from stdin.
      relayedArgs: CLAUDE_LOGIN_ARGS,
      terminalArgs: CLAUDE_LOGIN_ARGS,
      acceptsCode: true,
    };
  }

  private async withLoginCommand(status: AuthStatus): Promise<AuthStatus> {
    if (status.authenticated || status.loginCommand) {
      return status;
    }

    return {
      ...status,
      loginCommand: await getClaudeLoginCommand(),
    };
  }

  private async getCliAuthStatus(): Promise<AuthStatus | null> {
    if (this.cliAuthPromise !== null) return this.cliAuthPromise;
    const pending = this.readCliAuthStatus();
    this.cliAuthPromise = pending;
    try {
      return await pending;
    } finally {
      this.cliAuthPromise = null;
    }
  }

  private async readCliAuthStatus(): Promise<AuthStatus | null> {
    try {
      const claudePath = resolveLocalClaudeCodeExecutable();
      if (!claudePath) return null;
      const { stdout } = await execFileAsync(claudePath, ["auth", "status"], {
        encoding: "utf-8",
        timeout: 5000,
      });

      const parsed = JSON.parse(stdout) as {
        loggedIn?: boolean;
        email?: string;
      };

      if (typeof parsed.loggedIn !== "boolean") {
        return null;
      }

      return {
        installed: true,
        authenticated: parsed.loggedIn,
        enabled: parsed.loggedIn,
        user: parsed.email ? { email: parsed.email } : undefined,
      };
    } catch {
      return null;
    }
  }

  /** Check whether YA has an executable Claude Code runtime to launch. */
  private async isClaudeCliInstalled(): Promise<boolean> {
    const executable = resolveLocalClaudeCodeExecutable();
    // Installation can change after this module resolved the executable.
    // Recheck the captured path before admitting a saved startup attempt.
    return (
      executable !== undefined &&
      (await resolvePathExecutableAsync(executable)) !== undefined
    );
  }

  /**
   * Reported Claude model id → canonical YA alias, matched by family component.
   * Anthropic has shipped both "{family}-{version}" (claude-opus-4-8) and
   * "{version}-{family}" (claude-3-5-sonnet), so we look for the family anywhere
   * in the name. One-to-(zero or more): we return the plain alias ("sonnet",
   * not "sonnet[1m]"/"best") because the reported id can't say which the user
   * actually launched. Used only to recover a keying id for non-YA-started
   * sessions. See topics/provider-abstraction.md § Per-model settings keying.
   */
  yaModelIdForReported(reported: string | undefined): string | undefined {
    if (!reported) return undefined;
    return claudeModelFamily(reported);
  }

  /**
   * Get available Claude models.
   * Fetches dynamically from SDK via a probe session, cached for an hour or
   * until `forceRefresh`. A failed re-probe keeps the last live list; with
   * none, or without authentication, it returns the built-in fallback.
   */
  async getAvailableModels(options?: {
    forceRefresh?: boolean;
  }): Promise<ModelInfo[]> {
    const forceRefresh = options?.forceRefresh === true;
    if (
      !forceRefresh &&
      this.cachedModels &&
      Date.now() - this.cachedModelsAt < CLAUDE_MODEL_CACHE_TTL_MS
    ) {
      return this.projectAdditionalModels(this.cachedModels);
    }

    // Check if user is authenticated before trying to probe
    const authStatus = await this.getAuthStatus();
    if (!authStatus.authenticated) {
      return this.useFallbackModels("Claude is not signed in");
    }

    // Join a probe already in progress unless the caller asked for a new one.
    let probe = forceRefresh ? null : this.probePromise;
    let generation = this.modelCacheGeneration;
    if (!probe) {
      generation = ++this.modelCacheGeneration;
      probe = this.probeModels();
      this.probePromise = probe;
    }
    try {
      const models = mergeClaudeModels(await probe);
      this.acceptLiveModels(models, generation);
      return this.projectAdditionalModels(models);
    } catch (error) {
      console.warn("[Claude] Failed to probe models:", error);
      if (this.cachedModels) {
        if (
          generation === this.modelCacheGeneration &&
          this.modelCatalogStatus
        ) {
          this.modelCatalogStatus = {
            ...this.modelCatalogStatus,
            error: modelCatalogError(error),
          };
        }
        return this.projectAdditionalModels(this.cachedModels);
      }
      return this.useFallbackModels(modelCatalogError(error));
    } finally {
      if (this.probePromise === probe) this.probePromise = null;
    }
  }

  private useFallbackModels(error: string): ModelInfo[] {
    this.modelCatalogStatus = fallbackModelCatalog(error);
    return this.projectAdditionalModels(CLAUDE_MODELS_FALLBACK);
  }

  async getSubscriptionUsage(
    models: readonly ModelInfo[],
  ): Promise<ProviderSubscriptionUsage | null> {
    // Gateway and Ollama subclasses use Claude's SDK transport without a
    // claude.ai subscription account behind it.
    if (this.name !== "claude") return null;
    const authStatus = await this.getAuthStatus();
    if (!authStatus.authenticated) return null;

    try {
      const rawUsage = await this.runControlProbe(
        "Claude subscription usage probe",
        (sdkQuery) =>
          sdkQuery.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET(),
      );
      return normalizeClaudeSubscriptionUsage(rawUsage, models);
    } catch (error) {
      getLogger().debug(
        { error },
        "Claude subscription usage probe is unavailable",
      );
      return null;
    }
  }

  /**
   * Get filtered environment variables for child processes.
   * Subclasses can override to inject custom env vars (e.g., ANTHROPIC_BASE_URL).
   */
  protected getSubagentDepthEnvironment(): Record<string, string> {
    const operatorValue = process.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH;
    if (operatorValue !== undefined) {
      return { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: operatorValue };
    }
    const configuredValue = this.getConfiguredSubagentMaxDepth();
    return configuredValue === null
      ? {}
      : {
          CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: String(configuredValue),
        };
  }

  protected getEnv(
    _model?: string,
    _route?: GatewayRoute,
  ): Record<string, string | undefined> {
    return {
      ...filterEnvForChildProcess(),
      ...this.getSubagentDepthEnvironment(),
    };
  }

  /** Supplementary settings layered over user, project and local settings. */
  protected getSettings(
    _model?: string,
    _route?: GatewayRoute,
  ): Settings | undefined {
    return undefined;
  }

  /** Claude Code's model id can differ from the YA id used for routing. */
  protected modelForClaudeCode(
    model?: string,
    _route?: GatewayRoute,
  ): string | undefined {
    return normalizeClaudeLaunchModel(model);
  }

  protected getDisallowedTools(
    _model?: string,
    _route?: GatewayRoute,
  ): string[] | undefined {
    return undefined;
  }

  /** Settings and tool limits for a query that belongs to no session. */
  protected getHelperToolOptions(model?: string) {
    return claudeSessionToolOptions(
      this.getSettings(model),
      this.getDisallowedTools(model),
      undefined,
      undefined,
      true,
    );
  }

  /**
   * Normalize a live SDK model catalog and update this provider instance only.
   * Gateway subclasses may replace the SDK's built-in-plus-gateway catalog
   * with an authoritative gateway-only catalog.
   */
  protected async normalizeSupportedModels(
    models: ClaudeSdkModelInfo[],
  ): Promise<ModelInfo[]> {
    const mappedModels = mergeClaudeModels(
      models.map((model) => mapClaudeSdkModel(model)),
    );
    this.acceptLiveModels(mappedModels, ++this.modelCacheGeneration);
    return this.projectAdditionalModels(mappedModels);
  }

  /**
   * Build the systemPrompt option for the SDK query.
   * Default: use the full claude_code preset. Subclasses (e.g., Ollama) can
   * override to provide a simpler prompt that smaller models can follow.
   */
  protected getSystemPrompt(
    globalInstructions?: string,
  ):
    | string
    | { type: "preset"; preset: "claude_code"; append?: string }
    | undefined {
    return globalInstructions
      ? {
          type: "preset" as const,
          preset: "claude_code" as const,
          append: globalInstructions,
        }
      : { type: "preset" as const, preset: "claude_code" as const };
  }

  private async runControlProbe<T>(
    label: string,
    request: (sdkQuery: Query) => Promise<T>,
  ): Promise<T> {
    const abortController = new AbortController();

    // Keep the SDK process alive while the read-only control request completes.
    // Resolves (rather than rejects) on abort to avoid unhandled rejections.
    async function* waitForever(): AsyncGenerator<never> {
      await new Promise<void>((resolve) => {
        abortController.signal.addEventListener("abort", () => resolve());
      });
      yield* [];
    }

    try {
      const sdkQuery = query({
        prompt: waitForever(),
        options: {
          ...DEFAULT_CLAUDE_PROVIDER_GENERATION_OPTIONS,
          cwd: homedir(),
          abortController,
          permissionMode: "default",
          persistSession: false,
          pathToClaudeCodeExecutable: resolveLocalClaudeCodeExecutable(),
          env: this.getEnv(),
          ...this.getHelperToolOptions(),
        },
      });

      // The SDK's internal readMessages loop must be running for
      // the initialize control_response to be processed. Start
      // consuming the async iterator in the background.
      void (async () => {
        try {
          for await (const _ of sdkQuery) {
            // drain
          }
        } catch {
          // Expected — abort causes an error
        }
      })();

      return await withClaudeControlTimeout(request(sdkQuery), 15_000, label);
    } finally {
      abortController.abort();
    }
  }

  /**
   * Probe for available models by starting a minimal session.
   * The session doesn't send any messages - it just calls supportedModels()
   * on the SDK query and then aborts.
   */
  private async probeModels(): Promise<ModelInfo[]> {
    const models = await this.runControlProbe(
      "Claude model probe",
      (sdkQuery) => sdkQuery.supportedModels(),
    );
    return mergeClaudeModels(models.map((model) => mapClaudeSdkModel(model)));
  }

  /**
   * Synthesize a short on-return recap from recent assistant text. See
   * topics/recaps.md for the design rationale (SDK does not auto-emit
   * recaps in --print mode, so YA generates one ephemerally).
   *
   * Runs a non-persisted helper query so nothing lands in the underlying
   * session's JSONL. The `cheapest` helper token maps to Haiku for Claude.
   * The recap text is bounded by the
   * system prompt to roughly the Claude TUI's recap shape (≤40 words,
   * 1–2 plain sentences). The trailing "(disable recaps in /config)"
   * hint the TUI sometimes appends is a TUI affordance only — we do not
   * generate it here, so consumers do not need to strip it from YA-side
   * recaps; the renderer should still strip defensively in case the SDK
   * later forwards a TUI-shaped recap unchanged.
   */
  async generateSummary(
    request: SummaryGenerationRequest,
  ): Promise<SummaryGenerationResult> {
    switch (request.strategy) {
      case "side-session":
        return {
          text: await generateClaudeSideSessionRecap(
            this.host,
            request.recentAssistantText,
            request.model,
          ),
        };
      case "fork":
        return await generateClaudeForkSummary(this.host, request);
    }
  }

  async refreshPromptCache(
    options: ClaudePromptCacheRefreshOptions,
  ): Promise<PromptCacheRefreshResult> {
    return refreshClaudePromptCache(this.host, options);
  }

  async forkSession(options: ProviderForkOptions): Promise<ProviderForkResult> {
    return forkClaudeSession(this.host, options);
  }

  async startSession(options: StartSessionOptions): Promise<AgentSession> {
    return startAgentSelfSession(this.name, options, (resolved) =>
      startClaudeSession(this.host, resolved),
    );
  }

  /** Resolve and validate the actual native environment before readiness effects. */
  async validateNativeResumeSource(
    options: StartSessionOptions,
  ): Promise<void> {
    if (options.nativeResumeSource) await this.sessionEnvironment(options);
  }

  protected async sessionEnvironment(options: StartSessionOptions) {
    const autoCompactOverrideEnv = getClaudeAutoCompactOverrideEnv(
      options.launchCompactPercentOverride,
    );
    const baseClaudeEnv = {
      ...this.getEnv(options.model, options.gatewayRoute),
      ...options.agentEnvironment,
      // The Supervisor never mints one for a sandboxed or remote launch;
      // refusing here too keeps the token out if that ever changes.
      ...agentServerEnvironmentFor(options),
      ...agentApiEnvironmentFor(options),
      ...autoCompactOverrideEnv,
    };
    if (options.routerLaunch)
      Object.assign(
        baseClaudeEnv,
        claudeRouterEnvironment(
          options.routerLaunch,
          baseClaudeEnv.ANTHROPIC_CUSTOM_HEADERS,
        ),
      );
    if (options.nativeResumeSource) {
      if (!options.resumeSessionId)
        throw new Error("Native resume source requires a continuation id");
      assertProviderForkSource(
        {
          nativeSessionId: parseNativeSessionId(options.resumeSessionId),
          nativeSource: options.nativeResumeSource,
        },
        this.name,
      );
      return {
        baseClaudeEnv,
        effectiveCwd: await claudeNativeSourceEnvironment(
          options.nativeResumeSource,
          options.cwd,
          options.sessionSandbox,
          baseClaudeEnv,
        ),
      };
    }
    return {
      baseClaudeEnv,
      // Match the cwd used to predict the first transcript's project key.
      effectiveCwd:
        options.sessionSandbox?.projectPath ?? (await realpath(options.cwd)),
    };
  }
}

/**
 * Default Claude provider instance.
 * Can be imported for convenience or instantiated directly.
 */
export const claudeProvider = new ClaudeProvider();
