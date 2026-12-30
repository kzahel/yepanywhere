import { getLogger } from "../logging/logger.js";
import type { AgentMessageQueue } from "../sdk/messageQueue.js";
import type { UserMessage } from "../sdk/types.js";
import { senderGroups } from "./deferred-delivery-groups.js";
import type { ProcessDeferredQueue } from "./process-deferred-queue.js";
import type { ProcessEffortControl } from "./process-effort-control.js";
import type { ProcessInputAdmission } from "./process-input-admission.js";
import type { ProcessInputDelivery } from "./process-input-delivery.js";
import type {
  ProcessIdentity,
  ProcessLifecycleState,
} from "./process-lifecycle-state.js";
import type { ProcessLiveTranscript } from "./process-live-transcript.js";
import type { ProcessModelOptions } from "./process-model-selection.js";
import type { ProcessRecaps } from "./process-recaps.js";
import type { ProcessToolApprovals } from "./process-tool-approvals.js";
import type { ProcessViewerLifecycle } from "./ProcessViewerLifecycle.js";
import type { ClaudeSessionState } from "./provider-message-classification.js";
import type { ProviderRuntimeStatusTracker } from "./provider-runtime-status-tracker.js";

/** Every owner with work to settle or release when a turn ends. */
export interface TurnBoundaryHost {
  readonly identity: ProcessIdentity;
  readonly lifecycle: ProcessLifecycleState;
  readonly messageQueue: AgentMessageQueue;
  readonly admission: Pick<ProcessInputAdmission, "streamEnded">;
  readonly approvals: Pick<
    ProcessToolApprovals,
    "pendingCount" | "resolvePendingToolApprovals"
  >;
  readonly delivery: ProcessInputDelivery;
  readonly deferred: ProcessDeferredQueue;
  readonly effortControl: ProcessEffortControl;
  readonly recaps: Pick<ProcessRecaps, "flushPendingRecapRequest">;
  readonly runtimeStatus: Pick<ProviderRuntimeStatusTracker, "clearRetrying">;
  readonly transcript: Pick<ProcessLiveTranscript, "releaseActiveSteerEchoes">;
  readonly viewerLifecycle: Pick<
    ProcessViewerLifecycle,
    "isDetachingForServerReload" | "suspendIdleDeadline"
  >;
}

/**
 * Where one provider turn ends and the next begins: applies a pending effort,
 * waits for a steer still in flight, promotes held input, or settles to idle.
 */
export class ProcessTurnBoundary {
  constructor(
    private readonly host: TurnBoundaryHost,
    private readonly options: Pick<ProcessModelOptions, "interruptFn">,
  ) {}

  get supportsInterrupt(): boolean {
    return !!this.options.interruptFn;
  }

  /** Stop this turn while retaining the provider session. */
  async interrupt(options?: {
    source?: string;
    extraMessages?: UserMessage[];
    preamble?: string;
    beforeQueueDrain?: () => Promise<void>;
  }): Promise<boolean> {
    if (!this.options.interruptFn) {
      return false;
    }

    const log = getLogger();
    log.info(
      {
        event: "process_interrupt",
        sessionId: this.host.identity.sessionId,
        processId: this.host.identity.id,
        projectId: this.host.identity.projectId,
        currentState: this.host.lifecycle.state.type,
      },
      `Interrupting process: ${this.host.identity.sessionId}`,
    );

    if (this.host.deferred.compactionBlocksInput) return false;
    const interrupted = await this.options.interruptFn(options?.source);

    if (interrupted !== false) {
      await options?.beforeQueueDrain?.();
      this.host.approvals.resolvePendingToolApprovals("Operation interrupted");
      if (this.host.lifecycle.state.type === "waiting-input") {
        this.host.lifecycle.transitionToInTurnForWake("tool-approval-resolved");
      }
    }

    // The first batch tells the agent to treat prior work as resumable.
    if (interrupted !== false) {
      this.host.delivery.forgetInputBehindNote();
      const directDrained = this.host.messageQueue.drainAsync
        ? await this.host.messageQueue.drainAsync()
        : this.host.messageQueue.drain();
      this.host.delivery.steerHandoff.dequeued(directDrained);
      const deferredDrained = this.host.deferred.drainForInterrupt();

      this.deliverAfterInterrupt(
        [
          ...directDrained,
          ...deferredDrained,
          ...(options?.extraMessages ?? []),
        ],
        options?.preamble,
      );
      this.releaseHeldTurnBoundary();
    }

    return interrupted !== false;
  }

  handleSessionStateChanged(state: ClaudeSessionState): Promise<void> | void {
    switch (state) {
      case "idle":
        if (this.host.lifecycle.state.type !== "waiting-input") {
          return this.transitionToIdle();
        }
        break;

      case "running":
        this.host.delivery.steerHandoff.turnStarted();
        if (
          this.host.lifecycle.state.type === "waiting-input" &&
          this.host.approvals.pendingCount > 0
        ) {
          this.host.viewerLifecycle.suspendIdleDeadline();
          return;
        }
        if (this.host.lifecycle.state.type !== "in-turn") {
          this.host.lifecycle.transitionToInTurnForWake(
            "session-state-running",
          );
        } else {
          this.host.viewerLifecycle.suspendIdleDeadline();
        }
        break;

      case "requires_action":
        if (this.host.lifecycle.state.type === "idle") {
          this.host.lifecycle.transitionToInTurnForWake(
            "session-state-requires-action",
          );
        } else {
          this.host.viewerLifecycle.suspendIdleDeadline();
        }
        break;
    }
  }

  /** The provider ended its turn. Resolves once a pending effort applied. */
  transitionToIdle(options?: {
    applyPendingEffort?: boolean;
  }): Promise<void> | void {
    this.host.viewerLifecycle.suspendIdleDeadline();
    this.host.runtimeStatus.clearRetrying();
    if (this.host.deferred.compactionBlocksInput) {
      this.host.lifecycle.setState({ type: "idle", since: new Date() });
      return;
    }

    // A provider turn boundary ends the special steering-retention window.
    // Move any aged-out echoes back into the ordinary replay window to cover
    // the short gap before the provider's durable transcript becomes visible.
    this.host.transcript.releaseActiveSteerEchoes();

    if (
      options?.applyPendingEffort !== false &&
      this.host.effortControl.hasPendingEffort
    ) {
      return this.host.effortControl.applyAtTurnBoundary();
    }

    this.host.effortControl.effortBoundaryBlocked = false;
    this.finishTransitionToIdle();
  }

  /** Ends a turn that waited for a steer which no longer needs one. */
  releaseHeldTurnBoundary(): void {
    // A reload detaches this process while the provider's turn may go on.
    if (
      this.host.lifecycle.state.type !== "in-turn" ||
      this.host.viewerLifecycle.isDetachingForServerReload
    )
      return;
    // From the start of the turn end: settings can change while it is held.
    if (this.host.delivery.steerHandoff.releaseBoundary())
      void this.transitionToIdle();
  }

  /** The turn has ended: deliver what waited for it, or settle to idle. */
  finishTransitionToIdle(): void {
    if (
      !this.host.admission.streamEnded &&
      this.host.delivery.steerHandoff.holdBoundary()
    ) {
      this.host.lifecycle.transitionToInTurnForWake("user-message");
      return;
    }
    if (this.host.deferred.yaCommands.size > 0) {
      this.host.lifecycle.setState({ type: "idle", since: new Date() });
      return;
    }

    this.continueAfterTurnBoundary(true);
  }

  resumeDeliveryDeadlines(): void {
    this.host.deferred.observeStateChange();
  }

  continueAfterTurnBoundary(refreshIdleState = false): void {
    // Promote deferred messages as the same stitched user turn the provider
    // receives, so the live echo and later transcript catch-up agree.
    if (this.host.deferred.promoteEligibleDeferredAfterTurn()) {
      this.host.lifecycle.setState({ type: "in-turn" });
      return;
    }

    if (refreshIdleState || this.host.lifecycle.state.type !== "idle") {
      this.host.lifecycle.setState({ type: "idle", since: new Date() });
    }
    this.host.recaps.flushPendingRecapRequest();
  }

  /** An interrupt releases patient input too. Keep the drained order. */
  private deliverAfterInterrupt(all: UserMessage[], preamble?: string): void {
    if (all.length === 0) return;
    // Effort modifiers and compaction still require a turn boundary.
    if (
      all.some(
        (message) => message.metadata?.turnEffort || message.queuedCompact,
      )
    ) {
      for (const [index, message] of all.entries()) {
        this.host.deferred.deferMessage(
          index === 0 && !message.queuedCompact
            ? this.host.delivery.concatMessages([message], {
                interrupted: true,
                preamble,
              })
            : message,
          { promoteIfReady: false },
        );
      }
      if (this.host.lifecycle.state.type === "idle")
        this.host.deferred.promoteEligibleDeferredAfterTurn();
      return;
    }
    for (const [index, group] of senderGroups(all).entries()) {
      const combined = this.host.delivery.concatMessages(
        group,
        index === 0 ? { interrupted: true, preamble } : undefined,
      );
      this.host.deferred.queueMessage(combined, { allowSteer: false });
    }
  }
}
