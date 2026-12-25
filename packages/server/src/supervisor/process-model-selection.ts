import { getLogger } from "../logging/logger.js";
import type { SDKMessage } from "../sdk/types.js";
import type {
  ProcessIdentity,
  ProcessLifecycleState,
} from "./process-lifecycle-state.js";
import type { ProviderRuntimeStatusTracker } from "./provider-runtime-status-tracker.js";

const MODEL_SWITCH_RETRY_INTERRUPT_PREAMBLE =
  "The previous provider request was interrupted because the model changed while the provider was retrying. Continue under the newly selected model.";

export interface ProcessModelOptions {
  /** Function to change model mid-session (SDK 0.2.7+) */
  setModelFn?: (model?: string) => Promise<void>;
  /** Function to change the service tier without restarting the provider. */
  setServiceTierFn?: (serviceTier?: string) => Promise<void>;
  /** Function to interrupt current turn gracefully (SDK 0.2.7+) */
  interruptFn?: (source?: string) => Promise<undefined | boolean>;
}

/** The model settings a process starts with. */
interface LaunchModel {
  readonly model?: string;
  readonly requestedModel?: string;
  readonly serviceTier?: string;
}

/**
 * The model one process was asked for and the one its provider serves, plus
 * the context window and service tier that go with it.
 */
export class ProcessModelSelection {
  private _serviceTier: string | undefined;

  /**
   * The model the provider is serving (e.g. "claude-opus-5-5"): resolved from
   * the selection through the provider's catalog at launch and on each switch,
   * then kept current by each main-thread reply. `null` means an explicit
   * return to the provider default, whose model is not yet known.
   */
  private _resolvedModel: string | null | undefined;

  /** See `useModelResolver`. */
  private resolveModel?: (model: string | undefined) => string | undefined;

  /**
   * Current requested YA model id (launch alias, e.g. "opus"). Starts at the
   * exact launch request and follows mid-session model switches (which leave the
   * readonly `model` at its original value). Keys per-model settings.
   */
  private _requestedModel: string | null | undefined;

  /** Context window size reported by SDK in result messages' modelUsage */
  private _contextWindow: number | undefined;

  private readonly launchModel: string | undefined;

  constructor(
    private readonly identity: ProcessIdentity,
    private readonly lifecycle: ProcessLifecycleState,
    private readonly runtimeStatus: ProviderRuntimeStatusTracker,
    /** Ends the running turn, delivering what was queued behind it. */
    private readonly interrupt: (options: {
      preamble: string;
      beforeQueueDrain: () => Promise<void>;
    }) => Promise<boolean>,
    private readonly options: ProcessModelOptions & LaunchModel,
  ) {
    this.launchModel = options.model;
    this._requestedModel = options.requestedModel ?? options.model;
    this._serviceTier = options.serviceTier;
  }

  /**
   * The actual model used by the API, extracted from the first assistant
   * message. Falls back to the requested model until one arrives.
   */
  get resolvedModel(): string | undefined {
    if (this._resolvedModel === null) {
      return undefined;
    }
    return this._resolvedModel ?? this.launchModel;
  }

  get requestedModel(): string | undefined {
    if (this._requestedModel === null) {
      return undefined;
    }
    return this._requestedModel ?? this.launchModel;
  }

  get contextWindow(): number | undefined {
    return this._contextWindow;
  }

  get serviceTier(): string | undefined {
    return this._serviceTier;
  }

  get supportsSetModel(): boolean {
    return this.options.setModelFn !== undefined;
  }

  get supportsServiceTierChange(): boolean {
    return this.options.setServiceTierFn !== undefined;
  }

  /**
   * The served model, as each main-thread reply names it. A subagent's reply
   * may run another model and says nothing about this session's.
   */
  observeReplyModel(message: SDKMessage): void {
    const observedModel =
      message._selectedProviderModel ?? message.message?.model;
    if (
      message.type === "assistant" &&
      !message.parent_tool_use_id &&
      observedModel &&
      observedModel !== "<synthetic>" &&
      observedModel !== this._resolvedModel
    ) {
      this._resolvedModel = observedModel;
      this.lifecycle.emit({ type: "model-resolved", model: observedModel });
    }
  }

  /**
   * Capture context window from modelUsage in result messages. This is
   * the authoritative observation point (the only place the real,
   * account-resolved window exists); we emit a per-model observation
   * for each entry so it can be durably recorded regardless of whether
   * any client fetches this session's detail, and keep the max across
   * entries as this process's live-override window. The model id is
   * recorded exactly as the SDK reports it in modelUsage (no munging) —
   * observations should reflect what was actually observed.
   */
  observeModelUsage(message: SDKMessage): void {
    if (!message.modelUsage) return;
    const mu = message.modelUsage as Record<string, { contextWindow?: number }>;
    for (const [model, entry] of Object.entries(mu)) {
      if (entry.contextWindow && entry.contextWindow > 0) {
        this._contextWindow = Math.max(
          this._contextWindow ?? 0,
          entry.contextWindow,
        );
        this.lifecycle.emit({
          type: "context-window-observed",
          model,
          contextWindow: entry.contextWindow,
          provider: this.identity.provider,
        });
      }
    }
  }

  /**
   * Adopt the provider's resolver for model selections ("opus" →
   * "claude-opus-5-5", from its already-fetched catalog; undefined when it does
   * not know). Resolves the launch model now, unless a reply already named
   * one, and each later switch, so the process reports the served model
   * rather than an alias before the next reply.
   */
  useModelResolver(
    resolve: (model: string | undefined) => string | undefined,
  ): void {
    this.resolveModel = resolve;
    if (this._resolvedModel !== undefined) return;
    const resolved = resolve(this.requestedModel);
    if (resolved) {
      this._resolvedModel = resolved;
      this.lifecycle.emit({ type: "model-resolved", model: resolved });
    }
  }

  /** Select the service tier for subsequent provider turns. */
  async setServiceTier(serviceTier?: string): Promise<boolean> {
    if (!this.options.setServiceTierFn) {
      return false;
    }
    getLogger().info(
      {
        event: "service_tier_change",
        sessionId: this.identity.sessionId,
        processId: this.identity.id,
        oldServiceTier: this._serviceTier,
        newServiceTier: serviceTier,
      },
      `Changing service tier: ${this._serviceTier ?? "default"} → ${serviceTier ?? "default"}`,
    );
    await this.options.setServiceTierFn(serviceTier);
    this._serviceTier = serviceTier;
    this.lifecycle.emit({
      type: "configuration-applied",
      setting: "serviceTier",
    });
    return true;
  }

  /** Apply a model selection without restarting the provider. */
  async setModel(
    model?: string,
    requestedModel: string | null = model ?? null,
  ): Promise<boolean> {
    const setModel = this.options.setModelFn;
    if (!setModel) {
      return false;
    }

    const interruptsRetryingTurn =
      this.lifecycle.state.type === "in-turn" &&
      this.runtimeStatus.current?.kind === "retrying";
    if (interruptsRetryingTurn && !this.options.interruptFn) {
      return false;
    }

    const log = getLogger();
    log.info(
      {
        event: "model_change",
        sessionId: this.identity.sessionId,
        processId: this.identity.id,
        oldModel: this.launchModel,
        newModel: model,
      },
      `Changing model: ${this.launchModel} → ${model}`,
    );

    if (interruptsRetryingTurn) {
      const interrupted = await this.interrupt({
        preamble: MODEL_SWITCH_RETRY_INTERRUPT_PREAMBLE,
        beforeQueueDrain: () => setModel(model),
      });
      if (
        !interrupted &&
        this.lifecycle.state.type === "in-turn" &&
        this.runtimeStatus.current?.kind === "retrying"
      ) {
        throw new Error(
          "Provider retry could not be interrupted before changing models",
        );
      }
      this.runtimeStatus.clearRetrying();
    } else {
      await setModel(model);
    }

    this.recordModelSelection(model, requestedModel);
    return true;
  }

  recordModelSelection(
    model: string | undefined,
    requestedModel: string | null,
  ): void {
    // Follow switches, including an explicit return to provider default.
    // The readonly `model` remains the original launch value. An alias the
    // catalog cannot resolve stands only until the next reply names the model.
    this._resolvedModel =
      model === undefined ? null : (this.resolveModel?.(model) ?? model);
    this._requestedModel = requestedModel;
    this.lifecycle.emit({ type: "configuration-applied", setting: "model" });
  }
}
