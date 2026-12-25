import { exec } from "node:child_process";
import { realpath } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_CODEX_REASONING_SUMMARY,
  DEFAULT_GATEWAY_SERVICE_MODEL_LIMIT,
  HELPER_SIDE_MODEL_CHEAPEST,
  advertisedGatewayEffortLevels,
  codexProviderKey,
  gatewayModelEffort,
  gatewayServiceDisplayName,
  nearestGatewayEffortLevel,
  parseGatewayModelId,
  qualifiedGatewayModelId,
  tomlString,
  unionModelCatalogs,
  fromUrlProjectId,
  parseNativeSessionId,
  type EffortLevel,
  type ThinkingConfig,
  type GatewayEndpointEffortProbe,
  type GatewayModelEffort,
  type GatewayService,
  type ModelCatalogRoute,
  type ModelInfo,
  type SteeringMode,
} from "@yep-anywhere/shared";
import { getLogger } from "../../logging/logger.js";
import {
  CODEX_INSTALLATION_FAMILY,
  type ProviderInstallationCoordinator,
  providerInstallationCoordinator,
} from "../../services/ProviderInstallationCoordinator.js";
import { probeServiceEffort } from "../../services/GatewayEffortProbe.js";
import { gatewayAuthHeaders } from "../../services/gatewayServiceAuth.js";
import { codexCli } from "../cli-installation-runtime.js";
import { getCodexCliVersion } from "../cli-detection.js";
import {
  codexInitializeParams,
  initializeCodexAppServer,
  refreshCodexSkills,
} from "./codex-app-server-bootstrap.js";
import { normalizeSemver } from "./codex-model-catalog.js";
import { CodexSession } from "./codex-session.js";
import { forkCodexThread } from "./codex-fork-thread.js";
import {
  generateForkBackedSummary,
  generateSideSessionRecap,
} from "./codex-helper-threads.js";
import { withCodexHelperModelWithoutEffort } from "./codex-helper-model-catalog.js";
import type { CodexProviderHost } from "./codex-provider-host.js";
import type { CodexConfigSource } from "./codex-session-config.js";
import { selectCodexRecapHelperModel } from "./codex-summary-helpers.js";
import { waitForCodexOverloadRetry } from "./codex-turn-consumer.js";
import { STEER_TIMEOUT_MS } from "./steer-timeout.js";
import { nativeStorageScope } from "./native-storage-scope.js";
import { readFirstLine } from "../../utils/jsonl.js";
import { secretRedactor } from "../../utils/secretRedaction.js";
import { locateCodexThread } from "../../sessions/codex-thread-locator.js";
import { readCodexCompleteLaunchSettings } from "../../sessions/codex-launch-settings.js";
import { ProviderStartupUnavailable } from "./provider-startup-unavailable.js";
import {
  stripInheritedSessionWake,
  stripYaControlPlaneCredentials,
} from "./env-filter.js";
import type {
  AgentProvider,
  AgentSession,
  AuthStatus,
  ProviderForkOptions,
  ProviderForkResult,
  StartSessionOptions,
  SummaryGenerationRequest,
  SummaryGenerationResult,
  SummaryGatewayRoute,
} from "./types.js";
import { assertProviderForkSource } from "./types.js";

const log = getLogger().child({ component: "codex-oss-provider" });

/** Where a chosen model lives: a configured endpoint, or Ollama when absent. */
type CodexModelRoute = ModelCatalogRoute<string | undefined>;
const execAsync = promisify(exec);
/**
 * Carries a service's key to Codex, whose configuration names this variable.
 * The value stays out of the arguments, which other users can read.
 */
const GATEWAY_API_KEY_ENV = "CODEX_GATEWAY_API_KEY";
const LOCAL_DEFAULT_MODEL = "gpt-oss:20b";
const NATIVE_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isBuiltinLocalProvider(provider: string) {
  return provider === "ollama" || provider === "lmstudio";
}

function localResponsesBaseUrl(provider: "ollama" | "lmstudio"): string {
  const port = process.env.CODEX_OSS_PORT;
  const defaultPort = provider === "ollama" ? 11434 : 1234;
  return (
    process.env.CODEX_OSS_BASE_URL?.trim() ||
    `http://localhost:${port && /^\d+$/.test(port) && Number(port) <= 65535 ? Number(port) : defaultPort}/v1`
  );
}

function modelProviderArguments(
  key: string,
  name: string,
  baseUrl: string,
  wireApi: string,
  envKey?: string,
): string[] {
  return [
    "-c",
    `model_providers.${key}.name=${tomlString(name)}`,
    "-c",
    `model_providers.${key}.base_url=${tomlString(baseUrl)}`,
    "-c",
    `model_providers.${key}.wire_api=${tomlString(wireApi)}`,
    ...(envKey
      ? ["-c", `model_providers.${key}.env_key=${tomlString(envKey)}`]
      : []),
  ];
}

/**
 * Configuration for CodexOSS provider.
 */
export interface CodexOSSProviderConfig {
  /** Path to codex binary (auto-detected if not specified) */
  codexPath?: string;
  /** Local provider: "ollama" or "lmstudio" */
  localProvider?: "ollama" | "lmstudio";
  /** Shared installation owner (injectable for deterministic tests). */
  installationCoordinator?: ProviderInstallationCoordinator;
}

/** Local and gateway model sessions over the shared Codex app-server. */
export class CodexOSSProvider implements AgentProvider {
  readonly supportsNativeResumeSource = true;
  readonly name = "codex-oss" as const;
  readonly displayName = "CodexOSS";
  readonly supportsInlineImages = true;
  readonly supportsPermissionMode = true;
  /**
   * A configured endpoint's model can carry thinking effort, so the control
   * exists at the provider level and each model decides whether it appears.
   * A model nothing describes — every Ollama one, and any endpoint that states
   * nothing — says `supportsAdaptiveThinking: false` and shows no control,
   * which is what this flag being false used to achieve for all of them.
   */
  readonly supportsThinkingToggle = true;
  readonly supportsSlashCommands = true;
  readonly supportsSteering = true;
  readonly steering = {
    selection: "launch" as const,
    modes: ["gentle", "immediate"] as const,
    defaultMode: "gentle" as const,
  };
  readonly supportsNativeCompactThreshold = true;
  readonly supportsRecaps = true;

  private codexPath?: string;
  private getServices: () => readonly GatewayService[] = () => [];
  private modelRoutes = new Map<string, CodexModelRoute>();
  /**
   * What each model offered in its current service configuration. Replacing
   * an endpoint or its credentials must not inherit the old effort metadata.
   *
   * A launch cannot re-derive this: the per-model and per-endpoint sources live
   * in the catalog response, so resolving from configuration alone at launch
   * time would drop a selected effort for exactly the models whose levels came
   * from the endpoint rather than from the settings form.
   */
  private readonly modelDetails = new WeakMap<
    GatewayService,
    ReadonlyMap<string, { effort?: GatewayModelEffort; contextWindow?: number }>
  >();
  private readonly installationCoordinator: ProviderInstallationCoordinator;
  private readonly localProvider: "ollama" | "lmstudio";
  private getSteeringMode: () => SteeringMode | undefined = () => undefined;

  constructor(config: CodexOSSProviderConfig = {}) {
    this.codexPath = config.codexPath;
    this.installationCoordinator =
      config.installationCoordinator ?? providerInstallationCoordinator;
    this.localProvider = config.localProvider ?? "ollama";
  }

  setCodexPath(codexPath: string | undefined): void {
    this.codexPath = codexPath;
  }

  setSteeringModeGetter(getter: () => SteeringMode | undefined): void {
    this.getSteeringMode = getter;
  }

  getModelCatalogCacheKey(): string {
    return codexCli.catalogKey(this.installationCoordinator);
  }

  /**
   * Check if Codex CLI is installed.
   */
  async isInstalled(): Promise<boolean> {
    return (
      (await codexCli.find(this.codexPath, this.installationCoordinator)) !==
      null
    );
  }

  /**
   * Configured endpoints this provider may launch against.
   *
   * CodexOSS started as "Ollama, through Codex". A host that serves models
   * some other way — vLLM, llama.cpp, anything OpenAI-compatible — is reachable
   * by Codex through a model provider entry, so YA passes one at launch rather
   * than requiring Ollama to exist.
   */
  setGatewayServices(services: readonly GatewayService[]): void {
    this.setGatewayServicesGetter(() => services);
  }

  /**
   * Read the configured endpoints at each use rather than at configuration
   * time, so a settings change reaches the next launch without reconfiguring
   * the provider registry.
   */
  setGatewayServicesGetter(getServices: () => readonly GatewayService[]): void {
    this.getServices = getServices;
  }

  /**
   * The endpoints this provider may launch against, in the configured order.
   *
   * The catalog below follows this order, and so does the model picker. Keep it
   * the settings list's own order: Claude Gateway reaches the same endpoints
   * and shows them the same way, and a hoist here — of the default entry or of
   * anything else — would make one provider's picker disagree with the other's
   * for one set of services.
   */
  private codexServices(): readonly GatewayService[] {
    return this.getServices().filter(
      (service) => service.enabled && service.codexEnabled,
    );
  }

  /**
   * Check that something can serve a model: a configured endpoint, or Ollama.
   */
  async isAuthenticated(): Promise<boolean> {
    if (this.codexServices().length > 0) return true;
    // For OSS mode, we just need Ollama running
    if (this.localProvider === "ollama") {
      try {
        await execAsync("ollama list", { timeout: 5000 });
        return true;
      } catch {
        return false;
      }
    }
    // TODO: LMStudio check
    return false;
  }

  /**
   * Get authentication status.
   */
  async getAuthStatus(): Promise<AuthStatus> {
    const installed = await this.isInstalled();
    if (!installed) {
      return { installed: false, authenticated: false, enabled: false };
    }

    const authenticated = await this.isAuthenticated();
    return {
      installed: true,
      authenticated,
      enabled: authenticated,
    };
  }

  /**
   * Models from every configured endpoint, plus Ollama's when it is in use.
   *
   * `unionModelCatalogs` owns how colliding ids are qualified, so a CodexOSS
   * launch and a Claude Gateway launch name their source the same way.
   */
  async getAvailableModels(): Promise<ModelInfo[]> {
    return (await this.refreshModelCatalogs(this.codexServices())).models;
  }

  private async refreshModelCatalogs(services: readonly GatewayService[]) {
    const perSource = await Promise.all([
      ...services.map(async (service) => ({
        serviceId: service.id,
        models: await this.readServiceModels(service),
      })),
      ...(services.length === 0
        ? [
            {
              serviceId: undefined,
              models: await this.getOllamaModels(),
            },
          ]
        : []),
    ]);

    const read = perSource.filter(
      (
        source,
      ): source is { serviceId: string | undefined; models: ModelInfo[] } =>
        source.models !== undefined,
    );
    const { models, routes } = unionModelCatalogs(read);

    // An endpoint that could not be read this time keeps its last good routes,
    // as it does for Claude Gateway: a slow or restarting server must not send
    // a live session's next turn to the local provider, or leave it counted
    // against no endpoint so auto-stop kills the one it is using. Only a
    // successful read publishes a change.
    const refreshed = new Set(read.map((source) => source.serviceId));
    for (const [exposedId, route] of this.modelRoutes) {
      if (
        route.serviceId !== undefined &&
        !refreshed.has(route.serviceId) &&
        services.some((service) => service.id === route.serviceId) &&
        !routes.has(exposedId)
      ) {
        routes.set(exposedId, route);
      }
    }
    this.modelRoutes = routes;
    return { models, routes, refreshed };
  }

  /**
   * Read one endpoint's OpenAI-compatible catalog, or undefined when it cannot
   * be read now. An empty list is a real answer: the endpoint serves nothing.
   */
  private async readServiceModels(
    service: GatewayService,
  ): Promise<ModelInfo[] | undefined> {
    try {
      const response = await fetch(`${service.url}/v1/models`, {
        ...(service.apiKey ? { headers: gatewayAuthHeaders(service) } : {}),
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return undefined;
      const payload = (await response.json()) as {
        data?: {
          id?: unknown;
          max_model_len?: unknown;
          /** copilot-api states a model's reasoning support here. */
          capabilities?: { supports?: { reasoning_effort?: unknown } };
        }[];
      };
      if (!Array.isArray(payload.data)) return undefined;
      // The same sources Claude Gateway resolves from. A model reached over
      // the Responses API offers the same thinking effort it offers over the
      // Anthropic wire; only "none" differs, and that is expressed below.
      const probed = await probeServiceEffort(service, service.url, payload);
      const limit = service.maxModels ?? DEFAULT_GATEWAY_SERVICE_MODEL_LIMIT;
      const models: ModelInfo[] = [];
      const details = new Map<
        string,
        { effort?: GatewayModelEffort; contextWindow?: number }
      >();
      for (const row of payload.data) {
        if (models.length >= limit) break;
        const id = typeof row?.id === "string" ? row.id.trim() : "";
        if (!id) continue;
        const contextWindow =
          service.contextWindowTokens ??
          (typeof row.max_model_len === "number" && row.max_model_len > 0
            ? row.max_model_len
            : undefined);
        const modelProbe = probed.get(id);
        const effort = this.serviceModelEffort(service, id, {
          advertisedLevels: advertisedGatewayEffortLevels(row),
          ...(modelProbe ? { probed: modelProbe } : {}),
        });
        models.push({
          id,
          name: id,
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(effort
            ? {
                supportsEffort: true,
                supportedEffortLevels: effort.levels,
                // Codex reaches these endpoints over the Responses API, whose
                // `reasoning.effort` does carry "none", so a model that can
                // stop thinking can say so here — unlike the Anthropic wire
                // Claude Gateway speaks.
                supportedReasoningEfforts: [
                  ...(effort.noThinking ? [{ reasoningEffort: "none" }] : []),
                  ...effort.levels.map((reasoningEffort) => ({
                    reasoningEffort,
                  })),
                ],
                ...(effort.defaultLevel
                  ? {
                      defaultEffortLevel: effort.defaultLevel,
                      defaultReasoningEffort: effort.defaultLevel,
                    }
                  : {}),
                supportsAdaptiveThinking: true,
              }
            : {
                // Nothing describes this model's reasoning, so it offers no
                // thinking control rather than a guessed one. Said explicitly
                // because the client's default for an unstated model is to
                // offer the control.
                supportsEffort: false,
                supportsAdaptiveThinking: false,
              }),
        });
        details.set(id, { effort, contextWindow });
      }
      this.modelDetails.set(service, details);
      return models;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log.debug(
        {
          error: service.apiKey
            ? secretRedactor([service.apiKey])(message)
            : message,
          serviceId: service.id,
          url: service.url,
        },
        "Failed to read CodexOSS service models",
      );
      return undefined;
    }
  }

  /** The configured endpoint a model selection resolves to now. */
  resolveServiceForModel(
    model: string | undefined,
  ): { serviceId: string; modelId: string } | undefined {
    const route = this.resolveModelRoute(model);
    const service = this.serviceById(route.serviceId);
    return service
      ? { serviceId: service.id, modelId: route.modelId }
      : undefined;
  }

  async resolveLaunchGatewayRoute(
    model: string | undefined,
    options?: StartSessionOptions,
  ): Promise<ModelCatalogRoute | null> {
    const resume = options
      ? await this.resolveResumeRollout(options)
      : undefined;
    return this.resolveGatewayRoute(model, resume);
  }

  private async resolveGatewayRoute(
    model: string | undefined,
    resume?: { modelProvider?: string; model?: string },
  ): Promise<ModelCatalogRoute | null> {
    const services = this.codexServices();
    const requested = model === "default" ? undefined : model;
    const qualified = requested ? this.qualifiedModelRoute(requested) : null;
    if (qualified) return qualified;

    const savedKey = resume?.modelProvider;
    const gatewayResume = savedKey?.startsWith("ya_");
    const builtinLocalResume = Boolean(
      savedKey &&
        (isBuiltinLocalProvider(savedKey) || savedKey === "local") &&
        (!requested || !resume?.model || requested === resume.model),
    );
    if (services.length === 0 && !gatewayResume) return null;

    const modelId = requested ?? resume?.model;
    if (modelId) {
      const matches = (
        routes: Iterable<CodexModelRoute>,
        refreshed?: ReadonlySet<string | undefined>,
      ) => {
        const advertised = new Set(
          [...routes]
            .filter(
              (route) =>
                route.modelId === modelId &&
                (!refreshed || refreshed.has(route.serviceId)),
            )
            .map((route) => route.serviceId),
        );
        return services.filter((service) => advertised.has(service.id));
      };
      let candidates = matches(this.modelRoutes.values());
      let refreshed: ReadonlySet<string | undefined> | undefined;
      if (
        services.length > 0 &&
        (gatewayResume || builtinLocalResume || candidates.length === 0)
      ) {
        const catalog = await this.refreshModelCatalogs(services);
        // Codex keeps the original key after switching endpoints. Resolve a
        // resume from live catalogs before consulting that key or old routes.
        if (gatewayResume || builtinLocalResume) refreshed = catalog.refreshed;
        candidates = matches(catalog.routes.values(), refreshed);
      }
      if (candidates.length === 1)
        return { serviceId: candidates[0]!.id, modelId };

      const saved = services.filter(
        (service) => codexProviderKey(service) === savedKey,
      );
      const savedService = saved.length === 1 ? saved[0] : undefined;
      if (
        savedService &&
        (candidates.includes(savedService) ||
          (candidates.length === 0 &&
            modelId === resume?.model &&
            refreshed &&
            !refreshed.has(savedService.id)))
      )
        return { serviceId: savedService.id, modelId };

      if (candidates.length > 1) {
        const choices = candidates.map((service) =>
          qualifiedGatewayModelId(service.id, modelId),
        );
        throw new ProviderStartupUnavailable(
          `Model ${JSON.stringify(modelId)} is served by more than one Codex OSS gateway service; name one of: ${choices.join(", ")}`,
        );
      }
    }
    if (builtinLocalResume) return null;
    throw new ProviderStartupUnavailable(
      modelId
        ? `No Codex OSS gateway service resolves model ${JSON.stringify(modelId)}`
        : "No Codex OSS gateway service and model could be resolved; select a gateway model",
    );
  }

  /** Which configured endpoint serves a model, if any. */
  private resolveModelRoute(model: string | undefined): CodexModelRoute {
    if (!model) return { serviceId: undefined, modelId: model ?? "" };
    const known = this.modelRoutes.get(model);
    if (known) return known;
    return (
      this.qualifiedModelRoute(model) ?? {
        serviceId: undefined,
        modelId: model,
      }
    );
  }

  /** A `<serviceId>::<model>` id naming a configured endpoint. */
  private qualifiedModelRoute(model: string): ModelCatalogRoute | null {
    return parseGatewayModelId(model, (serviceId) =>
      this.codexServices().some((service) => service.id === serviceId),
    );
  }

  private serviceById(serviceId: string | undefined) {
    return serviceId
      ? this.codexServices().find((service) => service.id === serviceId)
      : undefined;
  }

  /**
   * What one of a service's models offers by way of thinking effort.
   *
   * `catalog` carries the per-model and per-endpoint sources, which are only
   * available while a catalog is being read. A launch resolving effort for an
   * already-chosen model passes none and gets the configured levels or the
   * built-in family — enough to place the selected level, since a launch never
   * needs to decide which levels to offer.
   */
  private serviceModelEffort(
    service: GatewayService,
    modelId: string,
    catalog: {
      advertisedLevels?: readonly EffortLevel[];
      probed?: GatewayEndpointEffortProbe;
    } = {},
  ): GatewayModelEffort | undefined {
    return gatewayModelEffort({
      modelId,
      ...(service.effortLevels === undefined
        ? {}
        : { configuredLevels: service.effortLevels }),
      ...(service.defaultEffortLevel === undefined
        ? {}
        : { configuredDefaultLevel: service.defaultEffortLevel }),
      ...(catalog.advertisedLevels?.length
        ? { advertisedLevels: catalog.advertisedLevels }
        : {}),
      ...(catalog.probed ? { probed: catalog.probed } : {}),
    });
  }

  private gatewayReasoningEffort(
    service: GatewayService | undefined,
    modelId: string | undefined,
    requested: EffortLevel | undefined,
    thinking: ThinkingConfig | undefined,
  ): EffortLevel | "none" | undefined {
    if (!service || !modelId) return undefined;
    const effort =
      this.modelDetails.get(service)?.get(modelId)?.effort ??
      this.serviceModelEffort(service, modelId);
    if (!effort) return undefined;
    if (thinking?.type === "disabled")
      return effort.noThinking ? "none" : effort.levels[0];
    return requested ? nearestGatewayEffortLevel(effort, requested) : undefined;
  }

  private async getOllamaModels(): Promise<ModelInfo[]> {
    if (this.localProvider !== "ollama") {
      return [];
    }

    try {
      const { stdout } = await execAsync("ollama list", { timeout: 5000 });
      const lines = stdout.trim().split("\n");

      if (lines.length < 2) {
        return [];
      }

      const models: ModelInfo[] = [];
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;

        // Parse: NAME ID SIZE MODIFIED
        const parts = line.split(/\s+/);
        if (parts.length >= 3) {
          const name = parts[0] ?? "";
          const sizeNum = Number.parseFloat(parts[2] ?? "0");
          const sizeUnit = parts[3]?.toUpperCase() ?? "";
          let sizeBytes: number | undefined;
          if (sizeUnit === "GB") {
            sizeBytes = Math.round(sizeNum * 1024 * 1024 * 1024);
          } else if (sizeUnit === "MB") {
            sizeBytes = Math.round(sizeNum * 1024 * 1024);
          }

          models.push({
            id: name,
            name: name,
            size: sizeBytes,
            // `ollama list` states a name and a size. Nothing describes the
            // model's reasoning, so it gets no thinking control — the same
            // answer a configured endpoint that describes nothing gets.
            supportsEffort: false,
            supportsAdaptiveThinking: false,
          });
        }
      }

      return models;
    } catch (error) {
      log.debug({ error }, "Failed to get Ollama models");
      return [];
    }
  }

  async getNewSessionNamespace(cwd: string) {
    return {
      family: "codex" as const,
      storageScope: await nativeStorageScope(
        resolve(
          await realpath(cwd),
          join(
            process.env.CODEX_HOME ||
              join(
                process.platform === "win32" ? userInfo().homedir : homedir(),
                ".codex",
              ),
            "sessions",
          ),
        ),
      ),
    };
  }

  private async resolveResumeRollout(
    options: StartSessionOptions,
  ): Promise<
    { filePath: string; modelProvider?: string; model?: string } | undefined
  > {
    const source = options.nativeResumeSource;
    const id = options.resumeSessionId;
    if (source) {
      if (!id || !source.filePath || options.sessionSandbox)
        throw new Error(
          "Codex OSS scoped continuation requires its local native source",
        );
      assertProviderForkSource(
        { nativeSessionId: parseNativeSessionId(id), nativeSource: source },
        this.name,
      );
      if (!NATIVE_UUID.test(id))
        throw new Error("Codex OSS scoped continuation requires a native UUID");
    } else if (!id || !NATIVE_UUID.test(id) || options.sessionSandbox) {
      return undefined;
    }

    const home =
      process.env.CODEX_HOME ||
      join(
        process.platform === "win32" ? userInfo().homedir : homedir(),
        ".codex",
      );
    if (!isAbsolute(home)) {
      if (source)
        throw new Error(
          "Codex OSS scoped continuation requires an absolute native home",
        );
      return undefined;
    }
    const scope = await realpath(join(home, "sessions")).catch((error) => {
      if (source || (error as NodeJS.ErrnoException).code !== "ENOENT")
        throw error;
      return undefined;
    });
    if (!scope) return undefined;
    let filePath = source?.filePath;
    if (!filePath) {
      const found = await locateCodexThread({
        sessionsDir: scope,
        threadId: id,
      });
      if (found.kind !== "found" || !found.session) return undefined;
      filePath = found.session.filePath;
    }

    const file = await realpath(filePath);
    const path = relative(scope, file);
    if (
      (source && scope !== source.native.storageScope) ||
      !path ||
      path === ".." ||
      path.startsWith(".." + sep) ||
      isAbsolute(path)
    ) {
      throw new Error(
        "Codex OSS continuation is outside the launch session store",
      );
    }
    const line = await readFirstLine(file, 1024 * 1024);
    const header = line ? JSON.parse(line) : null;
    if (
      header?.type !== "session_meta" ||
      header.payload?.id !== id ||
      (source &&
        (typeof header.payload.cwd !== "string" ||
          !isAbsolute(header.payload.cwd) ||
          (await realpath(header.payload.cwd)) !==
            (await realpath(fromUrlProjectId(source.projectId)))))
    ) {
      throw new Error(
        "Codex OSS continuation header does not match its native source",
      );
    }
    const modelProvider: unknown = header.payload.model_provider;
    if (modelProvider === undefined) return { filePath: file };
    if (
      typeof modelProvider !== "string" ||
      !(
        isBuiltinLocalProvider(modelProvider) ||
        modelProvider === "local" ||
        /^ya_[a-z0-9_]+$/.test(modelProvider)
      )
    ) {
      throw new Error(
        "Codex OSS cannot resume a thread owned by this native model provider",
      );
    }
    const model =
      !options.gatewayRoute &&
      (!options.model || !this.qualifiedModelRoute(options.model))
        ? (
            await readCodexCompleteLaunchSettings(file, id, {
              sessionsDir: scope,
            })
          )?.requestedModel
        : undefined;
    return { filePath: file, modelProvider, model };
  }

  private async ensureModelDetails(
    service: GatewayService | undefined,
    model: string | undefined,
  ): Promise<void> {
    if (
      service &&
      model &&
      service.effortLevels === undefined &&
      !this.modelDetails.get(service)?.has(model)
    )
      await this.readServiceModels(service);
  }

  private endpointHost(
    service: GatewayService | undefined,
    model: string,
    savedProvider?: string,
  ): CodexProviderHost & { configSource: CodexConfigSource } {
    const selectedProvider = service
      ? codexProviderKey(service)
      : this.localProvider;
    // Codex binds the saved provider key to the thread. Keep the key while
    // pointing its process-local configuration at the newly selected route.
    const modelProvider = savedProvider ?? selectedProvider;
    const serviceBaseUrl = service ? `${service.url}/v1` : undefined;
    const builtin = isBuiltinLocalProvider(modelProvider);
    // Codex takes no overrides for its built-in providers, so a thread saved
    // under one can be pointed at another address but not given a key.
    if (builtin && service?.apiKey)
      throw new ProviderStartupUnavailable(
        `This Codex thread was created with the built-in ${modelProvider} provider, which cannot send the API key ${gatewayServiceDisplayName(service)} requires; start a new session on that service`,
      );
    const providerArgs = builtin
      ? []
      : modelProviderArguments(
          modelProvider,
          service ? gatewayServiceDisplayName(service) : this.localProvider,
          serviceBaseUrl ?? localResponsesBaseUrl(this.localProvider),
          service?.codexWireApi ?? "responses",
          service?.apiKey ? GATEWAY_API_KEY_ENV : undefined,
        );
    return {
      name: this.name,
      resolveCodexCommand: async () => {
        const path = await codexCli.launch(
          this.codexPath,
          this.installationCoordinator,
        );
        if (!path) throw new Error("Codex CLI not found");
        return path;
      },
      getCodexEnv: () => {
        const env = stripInheritedSessionWake(
          stripYaControlPlaneCredentials(process.env),
        );
        delete env[GATEWAY_API_KEY_ENV];
        if (env.CODEX_HOME === "") delete env.CODEX_HOME;
        if (builtin && serviceBaseUrl) env.CODEX_OSS_BASE_URL = serviceBaseUrl;
        if (service?.apiKey) env[GATEWAY_API_KEY_ENV] = service.apiKey;
        return env;
      },
      appServerArgs: [
        ...providerArgs,
        "-c",
        `model_provider=${tomlString(modelProvider)}`,
      ],
      ...(service?.apiKey ? { appServerSecrets: [service.apiKey] } : {}),
      initializeAppServer: (appServer, clientName) =>
        initializeCodexAppServer(appServer, (experimental) =>
          codexInitializeParams(
            experimental,
            clientName?.trim() || "yep-anywhere",
          ),
        ),
      configSource: {
        modelProvider,
        reasoningSummary: () => DEFAULT_CODEX_REASONING_SUMMARY,
        planToolMode: () => "provider-default",
        cyberAccessProgram: () => "provider-default",
        subagentMaxDepth: () => null,
        cachedModels: () => undefined,
        gatewayReasoningEffort: (effort, thinking, modelId) =>
          this.gatewayReasoningEffort(
            service,
            modelId ?? model,
            effort,
            thinking,
          ),
      },
      getAvailableModels: async () =>
        service
          ? ((await this.readServiceModels(service)) ?? [])
          : this.getOllamaModels(),
    };
  }

  private async resolveHelperEndpoint(
    selection: string | undefined,
    source?: { modelProvider?: string; model?: string },
    pinnedRoute?: SummaryGatewayRoute,
  ) {
    const requested = selection === "default" ? undefined : selection;
    let route = pinnedRoute;
    let model = route?.modelId ?? requested;
    if (
      route === undefined &&
      requested &&
      requested !== HELPER_SIDE_MODEL_CHEAPEST
    ) {
      // A qualified selection remains qualified after the service is removed.
      route = parseGatewayModelId(requested, () => true) ?? undefined;
    }

    if (
      !source &&
      route === undefined &&
      (!requested || requested === HELPER_SIDE_MODEL_CHEAPEST)
    ) {
      const catalog = await this.refreshModelCatalogs(this.codexServices());
      const selected =
        selectCodexRecapHelperModel(requested, catalog.models) ??
        catalog.models[0]?.id;
      if (selected) route = catalog.routes.get(selected);
      model = route?.modelId;
    }

    if (route === undefined) {
      const savedProvider = source?.modelProvider;
      const inheritedLocal =
        savedProvider &&
        (isBuiltinLocalProvider(savedProvider) || savedProvider === "local") &&
        (!model || (source?.model !== undefined && model === source.model));
      route = inheritedLocal
        ? null
        : await this.resolveGatewayRoute(model, source);
    }

    const serviceId = route?.serviceId;
    const service = this.serviceById(serviceId);
    if (serviceId && !service)
      throw new ProviderStartupUnavailable(
        "The selected Codex OSS gateway service is unavailable",
      );

    model = route?.modelId ?? model;
    if (model === HELPER_SIDE_MODEL_CHEAPEST || (!model && service)) {
      const models = service
        ? ((await this.readServiceModels(service)) ?? [])
        : await this.getOllamaModels();
      model = selectCodexRecapHelperModel(model, models) ?? models[0]?.id;
      if (!model && service)
        throw new ProviderStartupUnavailable(
          `No Codex OSS recap model is available on ${gatewayServiceDisplayName(service)}`,
        );
    }
    model ??= source?.model ?? LOCAL_DEFAULT_MODEL;
    return {
      service,
      model,
      host: this.endpointHost(service, model, source?.modelProvider),
    };
  }

  private async resolveHelperRollout(
    nativeSessionId: ProviderForkOptions["nativeSessionId"],
    nativeSource: ProviderForkOptions["nativeSource"],
    cwd: string,
    model: string | undefined,
    sessionSandbox: ProviderForkOptions["sessionSandbox"],
  ) {
    const rollout = await this.resolveResumeRollout({
      cwd,
      resumeSessionId: nativeSessionId,
      nativeResumeSource: nativeSource,
      model,
      sessionSandbox,
    });
    if (!rollout)
      throw new Error("Codex OSS helper requires a readable native rollout");
    return rollout;
  }

  async forkSession(options: ProviderForkOptions): Promise<ProviderForkResult> {
    return this.installationCoordinator.withReadLease(
      CODEX_INSTALLATION_FAMILY,
      async () => {
        const settings = options.launchSettings;
        const selection = settings?.requestedModel ?? undefined;
        const source = await this.resolveHelperRollout(
          options.nativeSessionId,
          options.nativeSource,
          options.cwd,
          selection,
          options.sessionSandbox,
        );
        const { service, model, host } = await this.resolveHelperEndpoint(
          selection,
          source,
        );
        if (settings?.effort || settings?.thinking?.type === "disabled")
          await this.ensureModelDetails(service, model);
        const fork = await forkCodexThread(host, host.configSource, {
          ...options,
          ...(options.nativeSource
            ? {
                nativeSource: {
                  ...options.nativeSource,
                  filePath: source.filePath,
                },
              }
            : {}),
          launchSettings: {
            permissionMode: settings?.permissionMode ?? "default",
            serviceTier: settings?.serviceTier ?? null,
            thinking: settings?.thinking ?? null,
            effort: settings?.effort ?? null,
            requestedModel: model,
          },
        });
        return {
          ...fork,
          gatewayRoute: { serviceId: service?.id, modelId: model },
        };
      },
    );
  }

  async generateSummary(
    request: SummaryGenerationRequest,
  ): Promise<SummaryGenerationResult> {
    return this.installationCoordinator.withReadLease(
      CODEX_INSTALLATION_FAMILY,
      async () => {
        const signal = request.strategy === "fork" ? request.signal : undefined;
        const checkCancelled = () => {
          if (signal?.aborted)
            throw new DOMException(
              "Summary generation cancelled",
              "AbortError",
            );
        };
        checkCancelled();
        const source =
          request.strategy === "fork"
            ? await this.resolveHelperRollout(
                request.generatorSessionId,
                request.nativeSource,
                request.cwd,
                request.model,
                request.sessionSandbox,
              )
            : undefined;
        checkCancelled();
        const { service, model, host } = await this.resolveHelperEndpoint(
          request.model,
          source,
          request.gatewayRoute,
        );
        checkCancelled();
        await this.ensureModelDetails(service, model);
        checkCancelled();
        const effort = this.gatewayReasoningEffort(
          service,
          model,
          "low",
          undefined,
        );
        const run = async (helper: CodexProviderHost) => {
          checkCancelled();
          const turnSettings = effort
            ? { effort, summary: "auto" as const }
            : {};
          if (request.strategy === "side-session")
            return {
              text: await generateSideSessionRecap(
                helper,
                request.recentAssistantText,
                model,
                turnSettings,
              ),
            };
          return generateForkBackedSummary(
            helper,
            {
              ...request,
              model,
              ...(request.nativeSource && source
                ? {
                    nativeSource: {
                      ...request.nativeSource,
                      filePath: source.filePath,
                    },
                  }
                : {}),
            },
            turnSettings,
          );
        };
        return effort
          ? run(host)
          : withCodexHelperModelWithoutEffort(
              host,
              model,
              service &&
                (service.contextWindowTokens ??
                  this.modelDetails.get(service)?.get(model)?.contextWindow),
              run,
            );
      },
    );
  }

  async startSession(options: StartSessionOptions): Promise<AgentSession> {
    if (options.routerLaunch)
      throw new Error("Codex OSS requires a direct model endpoint");
    const resume = await this.resolveResumeRollout(options);
    if (resume && options.nativeResumeSource)
      options = {
        ...options,
        nativeResumeSource: {
          ...options.nativeResumeSource,
          filePath: resume.filePath,
        },
      };
    const route =
      options.gatewayRoute ??
      (await this.resolveGatewayRoute(options.model, resume));
    if (options.gatewayRoute === null && route)
      throw new ProviderStartupUnavailable(
        "Codex OSS gateway routing changed before launch; retry the launch",
      );
    const service = this.serviceById(route?.serviceId);
    if (route && !service)
      throw new Error("The selected Codex OSS gateway service is unavailable");

    const model =
      route?.modelId ??
      (options.model === "default" ? undefined : options.model) ??
      LOCAL_DEFAULT_MODEL;
    const endpoint = this.endpointHost(service, model, resume?.modelProvider);
    if (options.effort || options.thinking?.type === "disabled")
      await this.ensureModelDetails(service, model);

    const steeringMode = this.getSteeringMode();
    const installationLease =
      await this.installationCoordinator.acquireRuntimeLease(
        CODEX_INSTALLATION_FAMILY,
      );
    try {
      const launchPath = await endpoint.resolveCodexCommand();
      if (steeringMode === "immediate") {
        const version = normalizeSemver(
          await getCodexCliVersion(launchPath, this.installationCoordinator),
        );
        const [major = 0, minor = 0] = version?.split(".").map(Number) ?? [];
        if (major === 0 && minor < 164)
          throw new Error(
            `Immediate steering requires Codex 0.164.0 or newer (installed: ${version ?? "unknown"}). Update Codex or choose Gentle.`,
          );
      }

      const session = new CodexSession({
        host: {
          ...endpoint,
          resolveCodexCommand: async () => launchPath,
          refreshCodexSkills,
          cyberAccessProgram: () => "provider-default",
          cyberAccessDenials: new Set(),
          overloadRetryWait: waitForCodexOverloadRetry,
          steerTimeoutMs: () => STEER_TIMEOUT_MS,
        },
        options: { ...options, model },
        steeringMode,
        mcpAppViews: false,
        installationLease,
      });
      const agent = session.toAgentSession();
      if (service) agent.gatewayServiceId = service.id;
      agent.supportedModels = () => this.getAvailableModels();
      agent.setModel = async (selected) => {
        const qualified =
          selected &&
          parseGatewayModelId(
            selected,
            (id) => id === service?.id || this.serviceById(id) !== undefined,
          );
        if (qualified && qualified.serviceId !== service?.id)
          throw new Error(
            "Switching Codex OSS gateway services requires restarting the session",
          );
        const nativeModel =
          (qualified ? qualified.modelId : selected) ??
          (service ? undefined : LOCAL_DEFAULT_MODEL);
        if (
          session.runtimeState.turnEffortOverride ||
          options.thinking?.type === "disabled"
        )
          await this.ensureModelDetails(service, nativeModel);
        await session.setModel(nativeModel);
      };
      agent.setEffort = async (effort) => {
        if (effort)
          await this.ensureModelDetails(
            service,
            session.runtimeState.turnModelOverride ??
              session.runtimeState.resolvedModel,
          );
        await session.setEffort(effort);
      };
      return agent;
    } catch (error) {
      await installationLease.release();
      throw error;
    }
  }
}

export const codexOSSProvider = new CodexOSSProvider();
