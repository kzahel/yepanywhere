import { getLogger } from "../logging/logger.js";
import type { AgentProvider } from "../sdk/providers/types.js";
import type { Process } from "./Process.js";
import type { ContextUsage } from "./types.js";
import {
  compactIdleForNewTask,
  requireNewTaskIdle,
} from "./new-task-compaction.js";
import {
  crossesCompactThreshold,
  shouldYaOrchestrateCompactThreshold,
} from "./compact-threshold.js";
import type { ModelSettings } from "./model-settings.js";
import { queueProcessMessage } from "./queue-process-message.js";
import {
  isCompactBoundaryMessage,
  isCompactSuccessStatus,
  tryResumeCompaction,
} from "./resume-compaction.js";
import type { SupervisorOptions } from "./supervisor-options.js";

export interface SupervisorCompactionHost
  extends Pick<
    SupervisorOptions,
    "onSessionSummary" | "postCompactAction" | "sessionMetadataService"
  > {
  isAutomationPausedUntilUserTurn(sessionId: string): boolean;
  resolveProvider(modelSettings?: ModelSettings): AgentProvider | null;
  /** Re-check a process's patient queue after a cleared compact-first gate. */
  schedulePatientDeferredCheck(process: Process, delayMs: number): void;
}

/**
 * Owns YA-initiated compaction of live sessions: the idle threshold, the
 * compact-first gate of a patient item, and the action that follows a
 * settled compaction. Every record is keyed by process id and leaves with
 * `forgetProcess`.
 */
export class SessionCompactionCoordinator {
  /**
   * Last assistant-output version considered for YA-owned threshold compaction,
   * keyed by process id. One bounded check per completed assistant turn avoids
   * retriggering on the idle boundary produced by compaction itself.
   */
  private readonly compactThresholdCheckedAssistantVersion = new Map<
    string,
    number
  >();
  /**
   * Assistant-output version observed when a compaction last settled, keyed by
   * process id. Compaction rewrites the context, but the durable usage summary
   * still reports the pre-compaction token count until the next real turn is
   * recorded, so the true size is unknown until then.
   */
  private readonly compactionSettledAtAssistantVersion = new Map<
    string,
    number
  >();
  /**
   * Processes with a threshold compaction already started. Each attempt holds a
   * message subscription until the provider answers or the wait expires, so a
   * second attempt must never start while the first is outstanding.
   */
  private readonly thresholdCompactionInFlight = new Map<
    string,
    "threshold" | "patient" | "new-task"
  >();
  /**
   * Compact boundaries waiting for idle so a runtime-owned action can run
   * without interrupting in-flight compact work. No default action is installed.
   */
  private readonly pendingPostCompactAction = new Map<
    string,
    {
      inputIntentVersion: number;
    }
  >();

  constructor(private readonly host: SupervisorCompactionHost) {}

  /** The provider reported a completed compaction. */
  noteCompactionSettled(process: Process): void {
    this.compactionSettledAtAssistantVersion.set(
      process.id,
      process.assistantActivityVersion,
    );
  }

  forgetProcess(processId: string): void {
    this.compactThresholdCheckedAssistantVersion.delete(processId);
    this.compactionSettledAtAssistantVersion.delete(processId);
    this.thresholdCompactionInFlight.delete(processId);
    this.pendingPostCompactAction.delete(processId);
  }

  /**
   * Threshold-triggered speculative compaction (task 029). At the first idle
   * boundary after assistant output, check live usage and start the provider's
   * compact command immediately when the configured YA-owned threshold has
   * been crossed. This deliberately spends occasional unnecessary provider
   * compute so a later user request never has to initiate and await compaction.
   *
   * One assistant-output version is considered once, and nothing is
   * reconsidered until a real turn follows the last settled compaction. The
   * compact operation's own idle boundary therefore cannot recursively trigger
   * another compact, even though the durable usage summary keeps reporting the
   * pre-compaction token count until that next turn is recorded.
   */
  async maybeCompactAfterIdle(process: Process): Promise<void> {
    if (this.host.isAutomationPausedUntilUserTurn(process.sessionId)) return;
    const percent = process.compactAtContextPercent;
    if (typeof percent !== "number" || percent <= 0 || percent >= 100) return;
    if (process.state.type !== "idle") return;
    if (process.isRetainingProviderWork()) return;
    if (this.thresholdCompactionInFlight.has(process.id)) return;
    const provider = this.host.resolveProvider({
      providerName: process.provider,
    });
    if (
      !shouldYaOrchestrateCompactThreshold(
        provider,
        process.forceYaOrchestratedCompaction,
      )
    ) {
      return;
    }
    const assistantActivityVersion = process.assistantActivityVersion;
    const inputIntentVersion = process.inputIntentVersion;
    if (
      assistantActivityVersion <= 0 ||
      this.compactThresholdCheckedAssistantVersion.get(process.id) ===
        assistantActivityVersion
    ) {
      return;
    }
    // Context size after a compaction is unknown until the session produces a
    // turn under the rewritten context. Reading the pre-compaction total back
    // and acting on it is what turned one threshold compaction into thousands.
    const compactedAtVersion = this.compactionSettledAtAssistantVersion.get(
      process.id,
    );
    if (
      compactedAtVersion !== undefined &&
      assistantActivityVersion <= compactedAtVersion
    ) {
      return;
    }
    this.compactThresholdCheckedAssistantVersion.set(
      process.id,
      assistantActivityVersion,
    );

    // Prefer the route-resolved window; process.contextWindow can be undefined.
    const contextWindow =
      process.compactAtContextWindow ?? process.contextWindow;
    if (!contextWindow || contextWindow <= 0) return;

    let inputTokens: number | undefined;
    try {
      const summary = await this.host.onSessionSummary?.(
        process.sessionId,
        process.projectId,
        { contextUsageMode: "manual-compaction" },
      );
      inputTokens = summary?.contextUsage?.inputTokens;
    } catch {
      // Usage unavailable → never block the turn.
      return;
    }
    // A user turn that arrived while the summary was loading wins immediately;
    // do not interrupt it or make it wait for speculative work.
    if (
      process.state.type !== "idle" ||
      process.assistantActivityVersion !== assistantActivityVersion ||
      process.inputIntentVersion !== inputIntentVersion
    ) {
      return;
    }
    if (!crossesCompactThreshold(percent, contextWindow, inputTokens)) return;
    // A patient compaction gate may have claimed the process meanwhile.
    if (this.thresholdCompactionInFlight.has(process.id)) return;

    this.thresholdCompactionInFlight.set(process.id, "threshold");
    try {
      const attempt = await tryResumeCompaction(process, {
        expectedInputIntentVersion: inputIntentVersion,
      });
      if (attempt.status !== "completed") {
        getLogger().info(
          {
            event: "threshold_compaction_skipped",
            sessionId: process.sessionId,
            processId: process.id,
            status: attempt.status,
            percent,
            inputTokens,
            thresholdTokens: Math.round((percent / 100) * contextWindow),
          },
          "Idle threshold compaction did not complete",
        );
      }
    } catch (error) {
      getLogger().warn(
        {
          event: "threshold_compaction_failed",
          sessionId: process.sessionId,
          processId: process.id,
          error: error instanceof Error ? error.message : String(error),
        },
        "Idle threshold compaction errored",
      );
    } finally {
      this.thresholdCompactionInFlight.delete(process.id);
      // A gate that came due while this ran was turned away; revisit it.
      void this.maybeRunPatientCompactionGate(process);
    }
  }

  /**
   * Compact-first delivery for a patient item that reached its delivery
   * boundary with a threshold (topics/patient-topic-shift.md). Usage is read
   * at this boundary, not at queue time. Unknown or post-compaction usage is
   * never treated as above threshold. A completed compaction, or a provider
   * with no compact command, releases the item to deliver once; a failure
   * keeps it visibly queued until the user chooses what to do.
   */
  async maybeRunPatientCompactionGate(process: Process): Promise<void> {
    const due = process.dueCompactionGate;
    if (!due) return;
    if (this.host.isAutomationPausedUntilUserTurn(process.sessionId)) return;
    if (process.state.type !== "idle" || process.queueDepth > 0) return;
    if (this.thresholdCompactionInFlight.has(process.id)) return;
    this.thresholdCompactionInFlight.set(process.id, "patient");
    const log = getLogger();
    try {
      const inputIntentVersion = process.inputIntentVersion;
      const inputTokens = (await this.readUsageForCompactionGate(process))
        ?.inputTokens;
      if (process.dueCompactionGate?.tempId !== due.tempId) return;
      if (process.state.type !== "idle") return;
      const contextWindow =
        process.compactAtContextWindow ?? process.contextWindow;
      if (!crossesCompactThreshold(due.percent, contextWindow, inputTokens)) {
        process.setCompactionGate(due.tempId, "cleared");
        this.deliverAfterPatientCompactionGate(process);
        return;
      }

      process.setCompactionGate(due.tempId, "compacting");
      const attempt = await tryResumeCompaction(process, {
        expectedInputIntentVersion: inputIntentVersion,
      });
      log.info(
        {
          event: "patient_compaction_gate",
          sessionId: process.sessionId,
          processId: process.id,
          tempId: due.tempId,
          status: attempt.status,
          percent: due.percent,
          inputTokens,
        },
        "Patient item compact-first attempt settled",
      );
      switch (attempt.status) {
        case "completed":
        case "unavailable":
          process.setCompactionGate(due.tempId, "cleared");
          this.deliverAfterPatientCompactionGate(process);
          return;
        case "skipped":
          // New input or a turn won the race; the next boundary re-evaluates.
          process.setCompactionGate(due.tempId, "pending");
          return;
        case "failed":
          process.setCompactionGate(due.tempId, "failed", attempt.reason);
          return;
        case "timed-out":
          process.setCompactionGate(
            due.tempId,
            "failed",
            `compaction did not finish within ${Math.round(attempt.timeoutMs / 1000)}s`,
          );
          return;
      }
    } catch (error) {
      process.setCompactionGate(
        due.tempId,
        "failed",
        error instanceof Error ? error.message : String(error),
      );
    } finally {
      this.thresholdCompactionInFlight.delete(process.id);
    }
  }

  async newTaskUsage(
    process: Process,
  ): Promise<{ inputTokens?: number; contextWindow?: number }> {
    const initial = process.state;
    const intent = process.inputIntentVersion;
    requireNewTaskIdle(process, intent);
    const usage = await this.readUsageForCompactionGate(process);
    requireNewTaskIdle(process, intent);
    if (
      process.state !== initial ||
      this.thresholdCompactionInFlight.has(process.id)
    )
      throw new Error("The session changed while checking context usage");
    if (!usage) return {};
    return {
      inputTokens: usage.inputTokens,
      contextWindow:
        process.compactAtContextWindow ??
        process.contextWindow ??
        usage.contextWindow,
    };
  }

  async compactForNewTask(process: Process): Promise<void> {
    if (this.thresholdCompactionInFlight.has(process.id))
      throw new Error("Compaction is already in progress");
    this.thresholdCompactionInFlight.set(process.id, "new-task");
    try {
      await compactIdleForNewTask(process);
      this.noteCompactionSettled(process);
    } finally {
      this.thresholdCompactionInFlight.delete(process.id);
    }
  }

  private async readUsageForCompactionGate(
    process: Process,
  ): Promise<Pick<ContextUsage, "inputTokens" | "contextWindow"> | undefined> {
    // After a compaction, the durable summary still reports the old size
    // until a turn runs under the rewritten context; that is unknown usage.
    const compactedAtVersion = this.compactionSettledAtAssistantVersion.get(
      process.id,
    );
    if (
      compactedAtVersion !== undefined &&
      process.assistantActivityVersion <= compactedAtVersion
    ) {
      return undefined;
    }
    // Antigravity summaries contain no token count. Read the latest ACP
    // usage_update from bounded live replay, never across a checkpoint.
    if (process.provider === "antigravity") {
      const frame = process
        .getMessageHistory()
        .reverse()
        .find(
          (message) =>
            isCompactBoundaryMessage(message) ||
            isCompactSuccessStatus(message) ||
            (message.type === "system" && message.subtype === "token_usage"),
        );
      if (frame?.subtype !== "token_usage") return;
      const usage = frame.usage;
      if (
        !usage ||
        typeof usage !== "object" ||
        !("input_tokens" in usage) ||
        typeof usage.input_tokens !== "number" ||
        !Number.isSafeInteger(usage.input_tokens) ||
        usage.input_tokens <= 0
      )
        return;
      return {
        inputTokens: usage.input_tokens,
        contextWindow:
          typeof frame.model_context_window === "number"
            ? frame.model_context_window
            : undefined,
      };
    }
    try {
      const summary = await this.host.onSessionSummary?.(
        process.sessionId,
        process.projectId,
        { contextUsageMode: "manual-compaction" },
      );
      return summary?.contextUsage;
    } catch {
      return undefined;
    }
  }

  private deliverAfterPatientCompactionGate(process: Process): void {
    if (process.promoteDeferredAfterCompactionGate()) return;
    if (process.hasPatientDeferredMessages()) {
      this.host.schedulePatientDeferredCheck(process, 250);
    }
  }

  /**
   * The user's explicit choice for an item whose compact-first attempt
   * failed: deliver it at its ordinary boundary without compacting.
   */
  deliverPatientWithoutCompaction(process: Process, tempId: string): boolean {
    if (!process.setCompactionGate(tempId, "cleared")) return false;
    this.deliverAfterPatientCompactionGate(process);
    return true;
  }

  /** Hold the post-compact action until the process is next idle. */
  notePostCompactAction(process: Process): void {
    if (
      !this.host.postCompactAction ||
      this.thresholdCompactionInFlight.get(process.id) === "new-task"
    ) {
      this.pendingPostCompactAction.delete(process.id);
      return;
    }
    this.pendingPostCompactAction.set(process.id, {
      inputIntentVersion: process.inputIntentVersion,
    });
  }

  async maybePostCompactAction(process: Process): Promise<void> {
    const pending = this.pendingPostCompactAction.get(process.id);
    if (!pending) return;
    if (this.host.isAutomationPausedUntilUserTurn(process.sessionId)) {
      this.pendingPostCompactAction.delete(process.id);
      return;
    }
    if (!this.host.postCompactAction) {
      this.pendingPostCompactAction.delete(process.id);
      return;
    }
    if (process.state.type !== "idle") return;
    if (process.isRetainingProviderWork()) return;
    if (process.isTerminated) {
      this.pendingPostCompactAction.delete(process.id);
      return;
    }
    if (
      process.queueDepth > 0 ||
      process.hasPatientDeferredMessages() ||
      process.hasVolatileDeferredMessages()
    ) {
      this.pendingPostCompactAction.delete(process.id);
      return;
    }
    if (process.inputIntentVersion !== pending.inputIntentVersion) {
      this.pendingPostCompactAction.delete(process.id);
      return;
    }

    this.pendingPostCompactAction.delete(process.id);
    try {
      const message = this.host.postCompactAction(process);
      if (!message) return;
      const queued = await queueProcessMessage(
        process,
        message,
        this.host.sessionMetadataService,
        { allowSteer: false },
      );
      if (!queued.success) {
        getLogger().info(
          {
            event: "post_compact_action_skipped",
            sessionId: process.sessionId,
            processId: process.id,
            provider: process.provider,
            error: queued.error,
          },
          "Post-compact action was not accepted",
        );
      }
    } catch (error) {
      getLogger().info(
        {
          event: "post_compact_action_failed",
          sessionId: process.sessionId,
          processId: process.id,
          provider: process.provider,
          error: error instanceof Error ? error.message : String(error),
        },
        "Post-compact action failed",
      );
    }
  }
}
