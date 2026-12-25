import type { DurableLocalCommandMessage } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { NativeSessionBinding } from "./native-session-binding.js";
import type { ProcessInputAdmission } from "./process-input-admission.js";
import type { ProcessInputDelivery } from "./process-input-delivery.js";
import type {
  ProcessIdentity,
  ProcessLifecycleState,
} from "./process-lifecycle-state.js";
import type { ProcessLiveTranscript } from "./process-live-transcript.js";
import type { ProcessToolApprovals } from "./process-tool-approvals.js";
import type { ProcessViewerLifecycle } from "./ProcessViewerLifecycle.js";
import type { PromptCacheKeepalive } from "./prompt-cache-keepalive.js";
import {
  PROCESS_ABORT_TIMEOUT_MS,
  waitForLocalPidExit,
  waitUntilAbortDeadline,
} from "./provider-abort-verification.js";
import type { ProviderRuntimeStatusTracker } from "./provider-runtime-status-tracker.js";
import type { QueuedCompactionRun } from "./queued-compaction-run.js";
import type { ProcessAbortResult } from "./types.js";

export interface ProcessTeardownOptions {
  /** Abort function from real SDK */
  abortFn?: () => void | Promise<void>;
  /** Release a reload-safe proxy without terminating its provider session. */
  detachForServerReloadFn?: () => void | Promise<void>;
  /** Check if underlying CLI process is still alive (for stale detection) */
  isProcessAlive?: () => boolean;
}

/** Every owner that must stop, or be told, when its provider goes away. */
export interface ProcessTeardownHost {
  readonly identity: ProcessIdentity;
  readonly startedAt: Date;
  /** Whether a permanent YA identity requires a verified end. */
  readonly managed: boolean;
  readonly lifecycle: ProcessLifecycleState;
  readonly admission: ProcessInputAdmission;
  readonly approvals: Pick<
    ProcessToolApprovals,
    "pendingCount" | "resolvePendingToolApprovals"
  >;
  readonly compaction: Pick<QueuedCompactionRun, "fail" | "release">;
  readonly delivery: Pick<ProcessInputDelivery, "settleHeldNoteUnread">;
  readonly keepalive: Pick<PromptCacheKeepalive, "clearTimer">;
  readonly nativeBinding: Pick<NativeSessionBinding, "reject">;
  readonly replay: Pick<ProcessLiveTranscript["replay"], "stop">;
  readonly runtimeStatus: Pick<ProviderRuntimeStatusTracker, "clearRetrying">;
  readonly viewerLifecycle: ProcessViewerLifecycle;
  readonly pid: number | undefined;
  readonly isTerminated: boolean;
  /** The process's own abort, which callers may observe or replace. */
  abort(): Promise<ProcessAbortResult>;
  stopObservingInputQueue(): void;
}

/**
 * Ends one provider: stops the owners that depend on it, publishes why, and
 * proves it is gone before a replacement may claim the session.
 */
export class ProcessTeardown {
  /** Resolves when the provider iterator has fully ended (CLI exits). */
  private readonly exited: Promise<void>;
  private exitResolve: (() => void) | null = null;
  private abortInFlight: Promise<ProcessAbortResult> | null = null;
  /** Registry release is one event, regardless of which terminal path finishes. */
  private completionEmitted = false;

  constructor(
    private readonly host: ProcessTeardownHost,
    private readonly options: ProcessTeardownOptions,
  ) {
    this.exited = new Promise((resolve) => {
      this.exitResolve = resolve;
    });
  }

  get isAborting(): boolean {
    return this.abortInFlight !== null;
  }

  get isComplete(): boolean {
    return this.completionEmitted;
  }

  /** Whether reload can leave this provider running for its next owner. */
  get canDetach(): boolean {
    return this.options.detachForServerReloadFn !== undefined;
  }

  /** The provider iterator is ending because reload detached its client. */
  get isDetachingProvider(): boolean {
    return (
      this.canDetach && this.host.viewerLifecycle.isDetachingForServerReload
    );
  }

  resolveExit(): void {
    this.exitResolve?.();
    this.exitResolve = null;
  }

  /**
   * Terminate the process with a reason (e.g., staleness detection).
   * Unlike abort(), this records the reason for logging/debugging.
   * Also calls abortFn to kill the underlying CLI process, preventing
   * orphaned processes that continue running after Yep stops tracking them.
   */
  terminate(reason: string): void {
    if (this.host.managed) {
      void this.terminateAndWait(reason).catch(() => undefined);
      return;
    }
    if (!this.host.viewerLifecycle.hasUnverifiedProviderOwnership) {
      // Kill the underlying CLI process first (if available), so it doesn't
      // continue running as an orphan after we unregister from the Supervisor.
      this.requestProviderAbortWithoutWaiting(reason);
    }
    this.markTerminated(reason);
  }

  /**
   * Mark this process terminated, then wait until its provider runtime is
   * verified gone. Replacement ownership must not begin before this resolves.
   */
  async terminateAndWait(reason: string): Promise<ProcessAbortResult> {
    this.host.viewerLifecycle.beginTeardownVerification();
    this.markTerminated(reason);
    try {
      return await this.host.abort();
    } catch (error) {
      this.retainLifecycleTeardownFailure(
        `${reason} provider teardown failed`,
        error,
      );
      throw error;
    }
  }

  async abort(): Promise<ProcessAbortResult> {
    if (this.host.managed) {
      this.host.admission.transportFailed = true;
      this.host.viewerLifecycle.beginTeardownVerification();
    }
    const activeAbort = this.abortInFlight;
    if (activeAbort !== null) return activeAbort;

    const attempt = this.abortAndVerify();
    this.abortInFlight = attempt;
    try {
      return await attempt;
    } catch (error) {
      if (this.host.managed && !this.host.isTerminated) {
        this.retainLifecycleTeardownFailure(
          "managed provider abort teardown failed",
          error,
        );
      }
      throw error;
    } finally {
      if (this.abortInFlight === attempt) {
        this.abortInFlight = null;
      }
    }
  }

  /**
   * End this server generation's provider client without requiring the
   * provider runtime itself to exit. Used only for reload-safe runtimes whose
   * next owner is the replacement server generation.
   */
  async detachForServerReload(): Promise<void> {
    // Set this before the first await. The shutdown caller checks volatile
    // queue blockers immediately before entering here, so no client turn can
    // slip into YA-owned memory after that decision.
    const viewerPresencePublication =
      this.host.viewerLifecycle.prepareForServerReload();
    this.host.keepalive.clearTimer();
    this.host.replay.stop();
    this.host.runtimeStatus.clearRetrying();
    await viewerPresencePublication;
    const deadline = Date.now() + PROCESS_ABORT_TIMEOUT_MS;
    await waitUntilAbortDeadline(
      this.options.detachForServerReloadFn
        ? Promise.resolve(this.options.detachForServerReloadFn())
        : this.requestProviderAbort(),
      deadline,
      "Timed out detaching provider client for server reload",
    );
    await waitUntilAbortDeadline(
      this.exited,
      deadline,
      "Timed out waiting for provider iterator to detach",
    );
    if (this.host.lifecycle.state.type !== "terminated") {
      this.emitCompletion();
    }
    this.host.lifecycle.clearListeners();
  }

  reapIdle(): void {
    this.host.admission.streamEnded = true;
    this.host.lifecycle.emit({ type: "idle-reap" });
    void this.host.abort().catch((error) => {
      this.retainLifecycleTeardownFailure(
        "idle reap provider teardown failed",
        error,
      );
    });
  }

  /**
   * Mark the process as terminated due to an error or external termination.
   * Emits a terminated event and cleans up resources.
   */
  markTerminated(
    reason: string,
    error?: Error,
    options?: { failureNotice?: DurableLocalCommandMessage },
  ): void {
    if (this.host.lifecycle.state.type === "terminated") {
      return; // Already terminated
    }

    this.host.nativeBinding.reject(
      error ??
        new Error(
          `Process terminated before reporting a provider session id: ${reason}`,
        ),
    );

    const log = getLogger();
    const durationMs = Date.now() - this.host.startedAt.getTime();
    const pendingApprovalCount = this.host.approvals.pendingCount;

    log.warn(
      {
        event: "process_terminated",
        sessionId: this.host.identity.sessionId,
        processId: this.host.identity.id,
        projectId: this.host.identity.projectId,
        reason,
        errorMessage: error?.message,
        errorStack: error?.stack,
        durationMs,
        pendingApprovalCount,
        previousState: this.host.lifecycle.state.type,
      },
      `Process terminated: ${this.host.identity.sessionId} - ${reason}`,
    );

    this.host.viewerLifecycle.stop();
    this.host.keepalive.clearTimer();
    this.host.replay.stop();
    this.host.admission.streamEnded = true;
    this.host.runtimeStatus.clearRetrying();

    this.host.approvals.resolvePendingToolApprovals(
      `Process terminated: ${reason}`,
    );

    this.host.lifecycle.setState({ type: "terminated", reason, error });
    this.host.delivery.settleHeldNoteUnread();
    this.host.compaction.fail(
      "Provider ended before queued compaction completed",
    );
    this.host.compaction.release();
    this.host.lifecycle.emit({
      type: "terminated",
      reason,
      error,
      ...(options?.failureNotice
        ? { failureNotice: options.failureNotice }
        : {}),
    });
    if (this.host.viewerLifecycle.hasUnverifiedProviderOwnership) return;

    this.emitCompletion();

    // Resolve exit promise so abort() callers can wait for full termination
    this.resolveExit();
  }

  requestProviderAbortWithoutWaiting(reason: string): void {
    void this.requestProviderAbort().catch((error) => {
      getLogger().error(
        {
          event: "provider_abort_failed",
          sessionId: this.host.identity.sessionId,
          processId: this.host.identity.id,
          projectId: this.host.identity.projectId,
          reason,
          errorMessage: error instanceof Error ? error.message : String(error),
        },
        `Provider abort failed: ${this.host.identity.sessionId}`,
      );
    });
  }

  private emitCompletion(): void {
    if (this.completionEmitted) return;
    this.completionEmitted = true;
    this.host.stopObservingInputQueue();
    this.host.delivery.settleHeldNoteUnread();
    this.host.lifecycle.emit({ type: "complete" });
  }

  private retainLifecycleTeardownFailure(reason: string, error: unknown): void {
    if (this.completionEmitted) return;
    const failure = error instanceof Error ? error : new Error(String(error));
    getLogger().error(
      {
        event: "lifecycle_teardown_failed",
        sessionId: this.host.identity.sessionId,
        processId: this.host.identity.id,
        projectId: this.host.identity.projectId,
        reason,
        errorMessage: failure.message,
        errorStack: failure.stack,
      },
      `Provider teardown remains unverified: ${this.host.identity.sessionId}`,
    );
    this.host.lifecycle.setState({
      type: "terminated",
      reason,
      error: failure,
    });
    this.host.lifecycle.emit({ type: "terminated", reason, error: failure });
  }

  private async requestProviderAbort(): Promise<void> {
    await this.options.abortFn?.();
  }

  private async abortAndVerify(): Promise<ProcessAbortResult> {
    this.host.viewerLifecycle.stop();
    this.host.keepalive.clearTimer();
    this.host.replay.stop();
    this.host.runtimeStatus.clearRetrying();
    const pid = this.host.pid;
    const deadline = Date.now() + PROCESS_ABORT_TIMEOUT_MS;
    const providerAbortOutcome = this.requestProviderAbort().then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    let verification: ProcessAbortResult["verification"] | undefined;
    if (pid !== undefined) {
      const remainingMs = Math.max(0, deadline - Date.now());
      if (!(await waitForLocalPidExit(pid, remainingMs))) {
        throw new Error(`Provider PID ${pid} is still running after abort`);
      }
      // A provider may own descendants in the same process group after its
      // leader exits. When it exposes stronger liveness, let its shutdown
      // promise finish and require that group-level check to agree.
      // Only then does the group's own TERM/KILL ladder start, so it gets the
      // whole budget again.
      if (this.options.isProcessAlive?.()) {
        const abortOutcome = await waitUntilAbortDeadline(
          providerAbortOutcome,
          Date.now() + PROCESS_ABORT_TIMEOUT_MS,
          `Timed out waiting for provider process group ${pid} to stop`,
        );
        if (!abortOutcome.ok) throw abortOutcome.error;
        if (this.options.isProcessAlive?.() !== false) {
          throw new Error(
            `Provider process group for PID ${pid} is still running after abort`,
          );
        }
      }
      verification = "pid";
    } else {
      const abortOutcome = await waitUntilAbortDeadline(
        providerAbortOutcome,
        deadline,
        "Timed out waiting for provider shutdown",
      );
      if (!abortOutcome.ok) throw abortOutcome.error;
    }

    if (verification === undefined && this.options.isProcessAlive) {
      if (this.options.isProcessAlive() !== false) {
        throw new Error(
          "Provider still reports its process as running after abort",
        );
      }
      verification = "provider";
    } else if (verification === undefined) {
      await waitUntilAbortDeadline(
        this.exited,
        deadline,
        "Timed out waiting for provider iterator to stop",
      );
      verification = "iterator";
    }

    this.host.viewerLifecycle.completeTeardownVerification();
    this.emitCompletion();
    this.host.lifecycle.clearListeners();

    return {
      processId: this.host.identity.id,
      sessionId: this.host.identity.sessionId,
      ...(pid !== undefined ? { pid } : {}),
      verifiedStopped: true,
      verification,
    };
  }
}
