import type { ModelInfo } from "@yep-anywhere/shared";
import {
  findAntigravityConfigOption,
  isAntigravityEffortLevel,
  resolveAntigravityModelSelection,
  resolveAntigravityTargetEffort,
  splitAntigravityLegacyModel,
} from "./antigravity-models.js";
import type {
  AntigravityConfigOption,
  AntigravityRuntime,
  AntigravitySessionSetup,
  AntigravityUpdate,
} from "./antigravity-runtime.js";
import type { StartSessionOptions } from "./types.js";

/**
 * One session's native model and thinking level. `agy` reports both as config
 * options, replaced as a whole by each change it answers or announces.
 */
export class AntigravitySessionConfig {
  private configOptions: AntigravityConfigOption[];
  private readonly initialModel: string | undefined;
  private resolvedModel: string | undefined;
  private defaultEffort: string | undefined;
  /** One observed Auto level per model in this session's native catalog. */
  private readonly autoEfforts = new Map<string, string>();
  private hasExplicitEffortOverride = false;
  private pendingCount = 0;
  private tail = Promise.resolve();

  constructor(
    private readonly runtime: Pick<AntigravityRuntime, "call">,
    private readonly sessionId: string,
    setup: AntigravitySessionSetup,
    private readonly models: readonly ModelInfo[],
    private readonly routedModels: readonly ModelInfo[] | undefined,
    /** Called when a serialized change ends, so held input may continue. */
    private readonly changed: () => void,
  ) {
    this.configOptions = setup.configOptions ?? [];
    this.initialModel = resolveAntigravityModelSelection(
      this.configOptions,
      setup.models?.currentModelId,
    );
    this.resolvedModel = this.initialModel;
    this.defaultEffort = this.currentThought()?.currentValue;
    if (this.resolvedModel && this.defaultEffort)
      this.autoEfforts.set(this.resolvedModel, this.defaultEffort);
  }

  /** The model `agy` currently has selected. */
  get model(): string | undefined {
    return this.resolvedModel;
  }

  /** Whether a serialized change is waiting or running. */
  get pending(): boolean {
    return this.pendingCount > 0;
  }

  get offersModels(): boolean {
    return !!findAntigravityConfigOption(this.configOptions, "model");
  }

  /** Runs changes one at a time, in the order they were asked for. */
  serialize<T>(operation: () => Promise<T>): Promise<T> {
    this.pendingCount++;
    const runOp = async () => {
      try {
        return await operation();
      } finally {
        this.pendingCount--;
        this.changed();
      }
    };
    const next = this.tail.then(runOp, runOp);
    this.tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async selectModel(
    requested: string | undefined,
    keepInitialWhenDefault: boolean,
  ): Promise<void> {
    const explicit =
      requested && requested !== "default" && requested !== "auto"
        ? requested
        : undefined;
    const target =
      explicit ?? (keepInitialWhenDefault ? undefined : this.initialModel);
    if (!target) return;
    const legacy = splitAntigravityLegacyModel(target, this.models);
    const base = legacy?.modelId ?? target;
    const override = this.hasExplicitEffortOverride
      ? this.currentThought()?.currentValue
      : undefined;
    if (base !== this.resolvedModel)
      await this.switchModel(target, base, override);
    const selectedEffort =
      legacy?.embeddedEffort ??
      (isAntigravityEffortLevel(override) ? override : undefined);
    if (
      selectedEffort &&
      this.currentThought()?.options?.some(
        (entry) => entry.value === selectedEffort,
      )
    ) {
      await this.selectThinking(undefined, selectedEffort, false);
    }
  }

  private async switchModel(
    target: string,
    base: string,
    override: string | undefined,
  ): Promise<void> {
    const modelOption = findAntigravityConfigOption(
      this.configOptions,
      "model",
    );
    if (
      !modelOption?.options?.some((entry) => entry.value === base) ||
      (this.routedModels?.length &&
        !this.routedModels.some((entry) => entry.id === base))
    ) {
      throw new Error(`Antigravity does not offer model "${target}"`);
    }
    // agy carries a compatible effort across base models. Clear an
    // explicit override first so the target inherits the Auto baseline.
    if (override) await this.selectThinking(undefined, undefined, true);
    await this.setOption(modelOption.id, base);
    this.resolvedModel = resolveAntigravityModelSelection(
      this.configOptions,
      base,
    );
    const observed = this.currentThought()?.currentValue;
    this.defaultEffort =
      (this.resolvedModel && this.autoEfforts.get(this.resolvedModel)) ||
      observed;
    if (this.resolvedModel && this.defaultEffort)
      this.autoEfforts.set(this.resolvedModel, this.defaultEffort);
    if (observed !== this.defaultEffort)
      await this.selectThinking(undefined, undefined, true);
  }

  async selectThinking(
    thinking: StartSessionOptions["thinking"],
    effort: StartSessionOptions["effort"],
    restoreModelDefault: boolean,
  ): Promise<void> {
    const thoughtOption = this.currentThought();
    const offered = thoughtOption?.options?.map((entry) => entry.value) ?? [];
    let target = resolveAntigravityTargetEffort(thinking, effort, offered);
    if (!thoughtOption) {
      if (effort !== undefined)
        throw new Error(
          `Model "${this.resolvedModel ?? "current"}" does not support configurable thinking levels`,
        );
      this.hasExplicitEffortOverride = false;
      return;
    }
    if (!target && restoreModelDefault && effort === undefined) {
      if (!this.defaultEffort && this.hasExplicitEffortOverride) {
        throw new Error(
          `Cannot restore default thinking level for model "${this.resolvedModel ?? "current"}"`,
        );
      }
      target = this.defaultEffort;
    }
    if (!target) return;
    if (
      thoughtOption.currentValue !== target &&
      (await this.setOption(thoughtOption.id, target))
    )
      this.resolvedModel = resolveAntigravityModelSelection(
        this.configOptions,
        this.resolvedModel,
      );
    this.hasExplicitEffortOverride =
      effort !== undefined || thinking?.type === "disabled";
  }

  /** Takes a change `agy` announced; false when the update is not one. */
  observe(update: AntigravityUpdate): boolean {
    if (
      update.sessionUpdate !== "config_option_update" ||
      !Array.isArray(update.configOptions)
    )
      return false;
    this.configOptions = update.configOptions;
    const selected = resolveAntigravityModelSelection(
      this.configOptions,
      this.resolvedModel,
    );
    if (!this.pending && selected && selected !== this.resolvedModel) {
      this.defaultEffort = this.autoEfforts.get(selected);
      const observed = this.currentThought()?.currentValue;
      if (!this.defaultEffort && observed && !this.hasExplicitEffortOverride) {
        this.defaultEffort = observed;
        this.autoEfforts.set(selected, observed);
      }
    }
    this.resolvedModel = selected;
    return true;
  }

  private currentThought(): AntigravityConfigOption | undefined {
    return findAntigravityConfigOption(this.configOptions, "thought_level");
  }

  /** Whether `agy` answered with the options that now apply. */
  private async setOption(configId: string, value: string): Promise<boolean> {
    const response = await this.runtime.call<{
      configOptions?: AntigravityConfigOption[];
    }>("session/set_config_option", {
      sessionId: this.sessionId,
      configId,
      value,
    });
    if (!Array.isArray(response?.configOptions)) return false;
    this.configOptions = response.configOptions;
    return true;
  }
}
