import type { EffortLevel, ThinkingConfig } from "@yep-anywhere/shared";
import type { AgentSelfSelection } from "../agent-tools/protocol.js";
import { getLogger } from "../logging/logger.js";
import type { AgentMessageQueue } from "../sdk/messageQueue.js";
import { applyModelAndEffort, ConfigurationHold } from "./configurationHold.js";
import type {
  ProcessIdentity,
  ProcessLifecycleState,
} from "./process-lifecycle-state.js";
import type {
  ProcessModelOptions,
  ProcessModelSelection,
} from "./process-model-selection.js";

export interface ProcessEffortOptions {
  /** Function to change max thinking tokens at runtime (SDK 0.2.7+) */
  setMaxThinkingTokensFn?: (tokens: number | null) => Promise<void>;
  /** Function to change effort without restarting the provider process. */
  setEffortFn?: (effort?: EffortLevel) => Promise<void>;
  /** Publish selected/pending settings to the optional owning-session projection. */
  publishAgentSelfSelectionFn?: (
    selection: AgentSelfSelection,
  ) => void | Promise<void>;
  /** Whether effort changes can be published into an active provider turn. */
  effortUpdatesActiveTurn?: boolean;
}

/** The turn boundary that waits for a pending effort. */
export interface EffortBoundaryHost {
  finishTransitionToIdle(): void;
  continueAfterTurnBoundary(refreshIdleState: boolean): void;
  /** A settings change that held input inside a running turn is settled. */
  resumeDeliveryDeadlines(): void;
}

/**
 * Thinking and effort for one process. Provider writes run one at a time; an
 * effort chosen during a turn is applied at its end, before queued work.
 */
export class ProcessEffortControl {
  /** Thinking configuration (undefined = thinking disabled) */
  private _thinking: ThinkingConfig | undefined;

  /** Effort level for response quality */
  private _effort: EffortLevel | undefined;

  /** Latest effort selected while the current provider turn is still active. */
  private pendingEffortUpdate: { effort: EffortLevel | undefined } | null =
    null;

  /** Serializes provider effort controls so slower writes cannot win late. */
  private effortApplyTail: Promise<void> = Promise.resolve();

  effortBoundaryBlocked = false;

  /** Holds queued input while a multi-step settings change is unsettled. */
  readonly configurationHold = new ConfigurationHold();

  private effortBoundaryTransition: Promise<void> | null = null;

  constructor(
    private readonly identity: ProcessIdentity,
    private readonly lifecycle: ProcessLifecycleState,
    private readonly models: ProcessModelSelection,
    private readonly messageQueue: Pick<
      AgentMessageQueue,
      "setConfigurationInputHeld"
    >,
    private readonly boundary: EffortBoundaryHost,
    private readonly options: ProcessEffortOptions &
      Pick<ProcessModelOptions, "setModelFn"> & {
        readonly model?: string;
        readonly thinking?: ThinkingConfig;
        readonly effort?: EffortLevel;
      },
  ) {
    this._thinking = options.thinking;
    this._effort = options.effort;
  }

  get thinking(): ThinkingConfig | undefined {
    return this._thinking;
  }

  /**
   * Selected effort for subsequent responses. While a provider turn is active,
   * this reflects the queued next-turn selection before the provider control
   * request is applied at the turn boundary.
   */
  get effort(): EffortLevel | undefined {
    return this.pendingEffortUpdate
      ? this.pendingEffortUpdate.effort
      : this._effort;
  }

  /** Effort already accepted by the provider, excluding a queued next turn. */
  get appliedEffort(): EffortLevel | undefined {
    return this._effort;
  }

  get supportsThinkingModeChange(): boolean {
    return this.options.setMaxThinkingTokensFn !== undefined;
  }

  get supportsEffortChange(): boolean {
    return this.options.setEffortFn !== undefined;
  }

  get hasPendingEffort(): boolean {
    return this.pendingEffortUpdate !== null;
  }

  /** Apply the pending effort at a turn end; queued work waits until it is. */
  applyAtTurnBoundary(): Promise<void> {
    this.effortBoundaryBlocked = true;
    return this.completeEffortBoundaryTransition().catch((error) => {
      const requestedEffort = this.pendingEffortUpdate?.effort;
      const configurationError = new Error(
        "Failed to apply effort; queued work remains blocked until retry",
        { cause: error },
      );
      getLogger().error(
        {
          event: "effort_change_boundary_failed",
          sessionId: this.identity.sessionId,
          processId: this.identity.id,
          projectId: this.identity.projectId,
          requestedEffort,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        "Failed to apply effort before queued work",
      );
      this.lifecycle.emit({
        type: "configuration-error",
        setting: "effort",
        requestedValue: requestedEffort,
        error: configurationError,
      });
    });
  }

  /**
   * Update thinking config and effort after a dynamic change.
   */
  updateThinkingConfig(thinking?: ThinkingConfig, effort?: EffortLevel): void {
    this._thinking = thinking;
    this._effort = effort;
    this.lifecycle.emit({ type: "configuration-applied", setting: "thinking" });
  }

  /**
   * Change thinking mode at runtime via the deprecated setMaxThinkingTokens API.
   * On Opus 4.6+, 0 = disabled, any non-zero = adaptive.
   * Only supported by Claude SDK 0.2.7+.
   *
   * @param tokens - Non-zero to enable adaptive thinking, undefined/0 to disable
   * @returns true if the change was applied, false if not supported
   */
  async setMaxThinkingTokens(tokens: number | undefined): Promise<boolean> {
    if (!this.options.setMaxThinkingTokensFn) {
      return false;
    }

    const log = getLogger();
    log.info(
      {
        event: "thinking_mode_change",
        sessionId: this.identity.sessionId,
        processId: this.identity.id,
        oldThinking: this._thinking?.type,
        newThinking: tokens ? "adaptive" : "disabled",
      },
      `Changing thinking mode: ${this._thinking?.type ?? "disabled"} → ${tokens ? "adaptive" : "disabled"}`,
    );

    // SDK uses null to disable, we use undefined for consistency with our types
    await this.options.setMaxThinkingTokensFn(tokens ?? null);
    return true;
  }

  async setModelAndEffort(settings: {
    model?: string;
    requestedModel: string | null;
    thinking?: ThinkingConfig;
    effort?: EffortLevel;
  }): Promise<boolean> {
    const setModel = this.options.setModelFn;
    const setEffort = this.options.setEffortFn;
    if (!setModel || !setEffort) return false;
    this.messageQueue.setConfigurationInputHeld?.(true);
    const pending = this.pendingEffortUpdate;
    const applying = this.configurationHold.run(
      async (keepHeld) => {
        await this.effortApplyTail;
        await applyModelAndEffort(
          setModel,
          setEffort,
          settings,
          {
            model: this.models.resolvedModel ?? this.options.model,
            effort: this._effort,
          },
          keepHeld,
        );
        this._thinking = settings.thinking;
        this._effort = settings.effort;
        this.models.recordModelSelection(
          settings.model,
          settings.requestedModel,
        );
        if (pending) await this.clearPendingEffort(pending);
        return true;
      },
      () => {
        this.messageQueue.setConfigurationInputHeld?.(false);
        if (this.lifecycle.state.type === "idle" && !this.effortBoundaryBlocked)
          this.boundary.continueAfterTurnBoundary(false);
        else this.boundary.resumeDeliveryDeadlines();
      },
    );
    this.effortApplyTail = applying.then(
      () => undefined,
      () => undefined,
    );
    return applying;
  }

  async setEffort(effort?: EffortLevel): Promise<boolean> {
    if (!this.options.setEffortFn) return false;
    const pending = { effort };
    this.pendingEffortUpdate = pending;
    await this.options.publishAgentSelfSelectionFn?.({
      effort: effort ?? null,
      pendingEffort: true,
    });
    const canDeferUntilBoundary =
      (this.lifecycle.state.type === "in-turn" ||
        this.lifecycle.state.type === "waiting-input") &&
      !this.effortBoundaryBlocked;
    if (canDeferUntilBoundary && !this.options.effortUpdatesActiveTurn) {
      getLogger().info(
        {
          event: "effort_change_queued",
          sessionId: this.identity.sessionId,
          processId: this.identity.id,
          oldEffort: this._effort,
          newEffort: effort,
        },
        `Queued effort change: ${this._effort ?? "default"} → ${effort ?? "default"}`,
      );
      return true;
    }
    if (this.effortBoundaryBlocked) {
      await this.completeEffortBoundaryTransition();
    } else {
      try {
        await this.enqueuePendingEffortApplication();
      } catch (error) {
        if (
          !canDeferUntilBoundary ||
          this.configurationHold.active ||
          this.lifecycle.isTerminated
        ) {
          void this.clearPendingEffort(pending);
          throw error;
        }
        getLogger().info(
          {
            event: "effort_change_deferred_after_live_failure",
            sessionId: this.identity.sessionId,
            processId: this.identity.id,
            effort,
            err: error,
          },
          "Retained effort selection for the turn boundary after live update failed",
        );
      }
    }
    return true;
  }

  private async applyEffort(effort?: EffortLevel): Promise<void> {
    if (!this.options.setEffortFn) {
      throw new Error("Provider does not support dynamic effort changes");
    }

    getLogger().info(
      {
        event: "effort_change",
        sessionId: this.identity.sessionId,
        processId: this.identity.id,
        oldEffort: this._effort,
        newEffort: effort,
      },
      `Changing effort: ${this._effort ?? "default"} → ${effort ?? "default"}`,
    );
    await this.options.setEffortFn(effort);
    this._effort = effort;
    this.lifecycle.emit({ type: "configuration-applied", setting: "effort" });
  }

  private async applyPendingEffort(): Promise<void> {
    while (this.pendingEffortUpdate) {
      const pending = this.pendingEffortUpdate;
      try {
        await this.applyEffort(pending.effort);
      } catch (error) {
        if (this.pendingEffortUpdate !== pending) {
          continue;
        }
        throw new Error("Failed to apply queued effort change", {
          cause: error,
        });
      }
      await this.clearPendingEffort(pending);
    }
  }

  private async clearPendingEffort(
    pending: NonNullable<ProcessEffortControl["pendingEffortUpdate"]>,
  ): Promise<void> {
    if (this.pendingEffortUpdate !== pending) return;
    this.pendingEffortUpdate = null;
    await this.options.publishAgentSelfSelectionFn?.({
      effort: this._effort ?? null,
      pendingEffort: false,
    });
  }

  private enqueuePendingEffortApplication(): Promise<void> {
    const application = this.effortApplyTail.then(() =>
      this.applyPendingEffort(),
    );
    this.effortApplyTail = application.catch(() => {});
    return application;
  }

  private completeEffortBoundaryTransition(): Promise<void> {
    if (this.effortBoundaryTransition !== null) {
      return this.effortBoundaryTransition;
    }
    const transition = this.enqueuePendingEffortApplication().then(() => {
      this.effortBoundaryBlocked = false;
      this.boundary.finishTransitionToIdle();
    });
    this.effortBoundaryTransition = transition;
    void transition.then(
      () => {
        if (this.effortBoundaryTransition === transition) {
          this.effortBoundaryTransition = null;
        }
      },
      () => {
        if (this.effortBoundaryTransition === transition) {
          this.effortBoundaryTransition = null;
        }
      },
    );
    return transition;
  }
}
