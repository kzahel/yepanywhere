import { sessionActivityEventFromProcess } from "../sessions/session-runtime-overlay.js";
import type {
  ProcessStateEvent,
  ProcessTerminatedEvent,
  ProviderRuntimeStatusChangedEvent,
  SessionAbortedEvent,
  SessionCreatedEvent,
  SessionForkedEvent,
  SessionStatusEvent,
  SessionStopRequestedEvent,
  SessionUpdatedEvent,
  WorkerActivityEvent,
} from "../watcher/EventBus.js";
import { getLogger } from "../logging/logger.js";
import type { Process } from "./Process.js";
import type { WorkerQueue } from "./WorkerQueue.js";
import { countInterruptibleRestartWorkers } from "./restart-work.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import {
  encodeProjectId,
  type SessionOwnership,
  type SessionSummary,
} from "./types.js";
import {
  truncateSessionTitle,
  type AgentActivity,
  type PendingInputType,
  type ProviderName,
  type ProviderRuntimeStatus,
  type UrlProjectId,
} from "@yep-anywhere/shared";

/** Delays for initial title/messageCount reconciliation after session creation */
const INITIAL_RECONCILE_DELAYS_MS = [1000, 3000] as const;

export interface SupervisorEventHost
  extends Pick<SupervisorOptions, "eventBus" | "onSessionSummary"> {
  processes: ReadonlyMap<string, Process>;
  workerQueue: Pick<WorkerQueue, "length">;
  /** Saved creations admitted but not yet registered as processes. */
  pendingCreationStarts(): number;
  /** Re-plan patient deadlines; runs whether or not anything listens. */
  requestMaintenanceSweep(): void;
}

/** Publishes the supervisor's session, process and worker events. */
export class SupervisorEventPublisher {
  constructor(private readonly host: SupervisorEventHost) {}

  emitSessionForked(
    sessionId: string,
    sourceSessionId: string,
    location: { projectPath: string },
  ): void {
    if (!this.host.eventBus) return;

    const event: SessionForkedEvent = {
      type: "session-forked",
      sessionId,
      sourceSessionId,
      projectId: encodeProjectId(location.projectPath),
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  emitSessionAborted(
    sessionId: string,
    projectId: UrlProjectId,
    reason?: "idle-reap",
  ): void {
    if (!this.host.eventBus) return;

    const event: SessionAbortedEvent = {
      type: "session-aborted",
      sessionId,
      projectId,
      ...(reason ? { reason } : {}),
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  /**
   * Announce an intentional stop of the current turn before the interrupt is
   * attempted, so a listener sees it ahead of the idle report the stop causes.
   */
  emitSessionStopRequested(sessionId: string, projectId: UrlProjectId): void {
    if (!this.host.eventBus) return;

    const event: SessionStopRequestedEvent = {
      type: "session-stop-requested",
      sessionId,
      projectId,
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  emitOwnershipChange(
    sessionId: string,
    projectId: UrlProjectId,
    ownership: SessionOwnership,
  ): void {
    if (!this.host.eventBus) return;

    const event: SessionStatusEvent = {
      type: "session-status-changed",
      sessionId,
      projectId,
      ownership,
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  emitSessionCreated(process: Process, ownership: SessionOwnership): void {
    if (!this.host.eventBus) return;

    const now = new Date().toISOString();
    const optimistic = this.buildOptimisticSessionSeed(process);
    const info = process.getInfo();
    const session: SessionSummary = {
      id: process.sessionId,
      projectId: process.projectId,
      projectName: info.projectName,
      title: optimistic.title,
      fullTitle: optimistic.fullTitle,
      createdAt: now,
      updatedAt: now,
      messageCount: optimistic.messageCount,
      ownership,
      provider: process.provider,
      initialPrompt: optimistic.fullTitle ?? undefined,
      model: info.model,
      activity: info.state,
    };

    const event: SessionCreatedEvent = {
      type: "session-created",
      session,
      timestamp: now,
    };
    this.host.eventBus.emit(event);
  }

  private buildOptimisticSessionSeed(process: Process): {
    title: string | null;
    fullTitle: string | null;
    messageCount: number;
  } {
    const history = process.getMessageHistory();
    const firstUser = history.find(
      (msg) => msg.type === "user" && typeof msg.message?.content === "string",
    );
    const firstContent = firstUser?.message?.content;
    const fullTitle =
      typeof firstContent === "string" ? firstContent.trim() : "";
    if (!fullTitle) {
      return { title: null, fullTitle: null, messageCount: 0 };
    }

    const title = truncateSessionTitle(fullTitle) || null;

    return { title, fullTitle, messageCount: 1 };
  }

  scheduleInitialSessionReconciliation(
    sessionId: string,
    projectId: UrlProjectId,
  ): void {
    if (!this.host.eventBus || !this.host.onSessionSummary) return;

    for (const delayMs of INITIAL_RECONCILE_DELAYS_MS) {
      const timer = setTimeout(() => {
        void this.emitReconciledSessionUpdate(sessionId, projectId);
      }, delayMs);
      timer.unref();
    }
  }

  private async emitReconciledSessionUpdate(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<void> {
    if (!this.host.eventBus || !this.host.onSessionSummary) return;

    const summary = await this.host.onSessionSummary(sessionId, projectId);
    if (!summary) return;

    const event: SessionUpdatedEvent = {
      type: "session-updated",
      sessionId,
      projectId,
      title: summary.title,
      messageCount: summary.messageCount,
      updatedAt: summary.updatedAt,
      contextUsage: summary.contextUsage,
      model: summary.model,
      lastAgentText: summary.lastAgentText,
      asyncQuestions: summary.asyncQuestions,
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  emitAgentActivityChange(
    sessionId: string,
    projectId: UrlProjectId,
    activity: AgentActivity,
    pendingInputType?: PendingInputType,
  ): void {
    // A session settling into idle, draining its queue, or releasing provider
    // retention can move a patient-maintenance deadline earlier.
    this.host.requestMaintenanceSweep();
    if (!this.host.eventBus) return;

    const event: ProcessStateEvent = {
      type: "process-state-changed",
      sessionId,
      projectId,
      activity,
      pendingInputType,
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  /** Publish a live process's activity exactly as its session rows show it. */
  emitProcessActivity(process: Process): void {
    const { activity, pendingInputType } =
      sessionActivityEventFromProcess(process);
    this.emitAgentActivityChange(
      process.sessionId,
      process.projectId,
      activity,
      pendingInputType,
    );
    // Antigravity's log watcher skips what this server's own agent writes, and
    // Grok sessions are internally observed without a JSONL file watcher, so
    // nothing else reports what the turn left behind (such as [YA-ASK] or
    // [YA-DONE]).
    if (
      (process.provider === "antigravity" || process.provider === "grok") &&
      activity === "idle"
    )
      void this.emitReconciledSessionUpdate(
        process.sessionId,
        process.projectId,
      ).catch((error: unknown) => {
        getLogger().warn(
          { err: error, sessionId: process.sessionId },
          "SUPERVISOR: session was not reconciled after its turn",
        );
      });
  }

  emitProcessTerminated(
    sessionId: string,
    projectId: UrlProjectId,
    processId: string,
    provider: ProviderName,
    reason: string,
  ): void {
    if (!this.host.eventBus) return;

    const event: ProcessTerminatedEvent = {
      type: "process-terminated",
      sessionId,
      projectId,
      processId,
      provider,
      reason,
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  emitProviderRuntimeStatusChange(
    sessionId: string,
    projectId: UrlProjectId,
    providerRuntimeStatus: ProviderRuntimeStatus,
  ): void {
    if (!this.host.eventBus) return;

    const event: ProviderRuntimeStatusChangedEvent = {
      type: "provider-runtime-status-changed",
      sessionId,
      projectId,
      providerRuntimeStatus,
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  /**
   * Emit worker activity event for safe restart indicator.
   * Called when workers are added, removed, or change state.
   */
  emitWorkerActivity(): void {
    // Processes appearing and leaving move sessions between the owned and
    // unowned halves of the sweep.
    this.host.requestMaintenanceSweep();
    if (!this.host.eventBus) return;

    const interruptibleSessionCount = countInterruptibleRestartWorkers(
      this.host.processes.values(),
    );
    const queuedSessionMessageCount = this.getQueuedSessionMessageCount();

    const event: WorkerActivityEvent = {
      type: "worker-activity-changed",
      activeWorkers: this.host.processes.size,
      interruptibleSessionCount,
      queueLength: this.host.workerQueue.length,
      queuedSessionMessageCount,
      hasActiveWork: interruptibleSessionCount > 0,
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  private getQueuedSessionMessageCount(): number {
    let count =
      this.host.workerQueue.length + this.host.pendingCreationStarts();
    for (const process of this.host.processes.values()) {
      count += process.queueDepth;
      count += process.getDeferredQueueSummary().length;
    }
    return count;
  }

  /**
   * Get worker activity status for safe restart indicator.
   * Returns whether any workers are actively processing or waiting for input.
   */
  getWorkerActivity(): {
    activeWorkers: number;
    interruptibleSessionCount: number;
    queueLength: number;
    queuedSessionMessageCount: number;
    hasActiveWork: boolean;
  } {
    const interruptibleSessionCount = countInterruptibleRestartWorkers(
      this.host.processes.values(),
    );
    return {
      activeWorkers: this.host.processes.size,
      interruptibleSessionCount,
      queueLength: this.host.workerQueue.length,
      queuedSessionMessageCount: this.getQueuedSessionMessageCount(),
      hasActiveWork: interruptibleSessionCount > 0,
    };
  }
}
