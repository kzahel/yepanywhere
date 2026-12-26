import { randomUUID } from "node:crypto";
import type { AgentMessageQueue } from "../sdk/messageQueue.js";
import type {
  ProviderCommandResult,
  SDKMessage,
  UserMessage,
} from "../sdk/types.js";
import type { DeferredQueueEntry } from "./deferred-queue-entries.js";
import type { PatientQueuePersistence } from "./patient-queue-persistence.js";
import type { ProcessInputAdmission } from "./process-input-admission.js";
import type { ProcessInputDelivery } from "./process-input-delivery.js";
import type { ProcessLifecycleState } from "./process-lifecycle-state.js";
import { observeQueuedCompactionMessage } from "./queued-compaction-evidence.js";

interface QueuedCompactionOperation {
  entry: DeferredQueueEntry;
  started: boolean;
  fallback: boolean;
  inputYielded: boolean;
  dispatched: boolean;
  boundary: boolean;
  ready: boolean;
  failed?: string;
  uncertain?: boolean;
  timer: ReturnType<typeof setTimeout>;
}

/** The queue that holds the compaction, and the process that runs it. */
export interface QueuedCompactionHost {
  readonly acceptsCompactAsText: boolean;
  readonly lifecycle: ProcessLifecycleState;
  readonly admission: ProcessInputAdmission;
  readonly delivery: ProcessInputDelivery;
  readonly persistence: PatientQueuePersistence;
  readonly messageQueue: AgentMessageQueue;
  runProviderCommandFn?: (
    command: string,
    argument?: string,
  ) => Promise<ProviderCommandResult>;
  /** Whether a compaction already reserves the queue. */
  readonly blocksInput: boolean;
  readonly queueDepth: number;
  emitDeferredQueueChange(
    reason: "queued" | "promoted",
    tempId: string | undefined,
  ): void;
  removeEntry(entry: DeferredQueueEntry): void;
  transitionToIdle(): Promise<void> | void;
}

/**
 * Runs one queued compaction at a time: dispatches it, then holds the queue
 * until the provider proves how it ended.
 */
export class QueuedCompactionRun {
  private operation: QueuedCompactionOperation | null = null;

  constructor(private readonly host: QueuedCompactionHost) {}

  get active(): boolean {
    return this.operation !== null;
  }

  isRunning(entry: DeferredQueueEntry): boolean {
    return this.operation?.entry === entry;
  }

  /** The provider took this compaction's own input from its queue. */
  observeTakenInput(messages: readonly UserMessage[]): void {
    const compact = this.operation;
    if (
      compact?.fallback &&
      messages.some((message) => message.uuid === compact.entry.message.uuid)
    )
      compact.inputYielded = true;
  }

  start(entry: DeferredQueueEntry): boolean {
    if (
      this.host.queueDepth > 0 ||
      this.host.blocksInput ||
      this.host.admission.rejectionError()
    )
      return false;
    entry.compact = { state: "compacting" };
    // A patient command stops being replayable before any provider effect.
    const timer = setTimeout(() => {
      if (this.operation?.entry !== entry) return;
      entry.compact = {
        state: "unconfirmed",
        reason:
          "Compaction outcome unconfirmed after 180s; wait for completion or stop the session",
      };
      this.host.emitDeferredQueueChange("queued", entry.message.tempId);
    }, 180_000);
    timer.unref?.();
    const operation: QueuedCompactionOperation = {
      entry,
      started: false,
      fallback: false,
      inputYielded: false,
      dispatched: false,
      boundary: false,
      ready: false,
      timer,
    };
    this.operation = operation;
    this.host.lifecycle.setState({ type: "in-turn" });
    this.host.emitDeferredQueueChange("queued", entry.message.tempId);
    void this.dispatch(operation);
    return true;
  }

  fail(reason: string): void {
    const operation = this.operation;
    if (!operation) return;
    operation.failed = reason;
    operation.entry.compact = { state: "failed", reason };
    clearTimeout(operation.timer);
    this.host.emitDeferredQueueChange("queued", operation.entry.message.tempId);
  }

  release(): void {
    if (this.operation) clearTimeout(this.operation.timer);
    this.operation = null;
  }

  observe(message: SDKMessage): void {
    const operation = this.operation;
    if (!operation?.started || (operation.fallback && !operation.inputYielded))
      return;
    const seen = observeQueuedCompactionMessage(operation, message);
    if (seen.withdrawn) {
      operation.entry.compact = { state: "compacting" };
      this.host.emitDeferredQueueChange(
        "queued",
        operation.entry.message.tempId,
      );
    }
    if (seen.failure) this.fail(seen.failure);
    if (!operation.ready) return;
    this.completeIfReady();
    // A settled command has no turn result to end the turn; a turn that
    // compacted and then continues (agy with instructions) ends with its own.
    if (seen.settled && !this.operation && !operation.fallback)
      if (!operation.failed && !this.host.admission.rejectionError())
        void this.host.transitionToIdle();
  }

  private async dispatch(operation: QueuedCompactionOperation): Promise<void> {
    try {
      await this.host.persistence.waitForIdle();
      if (this.operation !== operation || this.host.admission.rejectionError())
        return;
      if (operation.entry.persistedQueueId) {
        await this.host.persistence.deleteItem(
          operation.entry.persistedQueueId,
        );
        if (
          this.operation !== operation ||
          this.host.admission.rejectionError()
        )
          return;
      }
      const command = operation.entry.message.queuedCompact!;
      operation.started = true;
      const reply = this.host.runProviderCommandFn
        ? await this.host.runProviderCommandFn(
            command.command,
            command.argument,
          )
        : { handled: false };
      if (this.operation !== operation || this.host.admission.rejectionError())
        return;
      // Codex and Antigravity would treat a declined command as a prompt.
      const result =
        !reply.handled && !this.host.acceptsCompactAsText
          ? { handled: true, error: "Provider declined native compact" }
          : reply;
      if (result.handled && result.error) {
        operation.dispatched = true;
        operation.ready = !result.uncertain;
        operation.uncertain = result.uncertain;
        this.fail(result.error);
        this.completeIfReady();
        if (!result.uncertain && !this.host.admission.rejectionError())
          void this.host.transitionToIdle();
        return;
      }
      if (!result.handled) {
        if (!this.host.messageQueue.subscribeYielded)
          throw new Error("Provider cannot confirm queued compact input");
        operation.fallback = true;
        operation.entry.message.uuid ??= randomUUID();
        const queued = this.host.delivery.queuePreparedMessage(
          {
            ...operation.entry.message,
            queuedCompact: undefined,
            metadata: { ...operation.entry.message.metadata, hidden: true },
          },
          { allowSteer: false },
        );
        if (!queued.success) {
          this.fail(queued.error ?? "Compact dispatch failed");
          this.release();
          return;
        }
      }
      const completed =
        result.handled &&
        result.completion === "completed" &&
        !result.uncertain;
      if (completed) {
        operation.boundary = true;
        operation.ready = true;
      }
      operation.dispatched = true;
      this.completeIfReady();
      if (completed && !this.host.admission.rejectionError())
        await this.host.transitionToIdle();
    } catch (error) {
      if (this.operation === operation) {
        operation.dispatched = true;
        operation.ready = !operation.started;
        operation.uncertain = operation.started;
        this.fail(error instanceof Error ? error.message : String(error));
        this.completeIfReady();
        if (!operation.started && !this.host.admission.rejectionError())
          void this.host.transitionToIdle();
      }
    }
  }

  private completeIfReady(): void {
    const operation = this.operation;
    if (!operation?.ready || !operation.dispatched) return;
    if (!operation.boundary && !operation.failed)
      this.fail("Provider ended without confirming compaction");
    this.release();
    if (!operation.failed) {
      this.host.removeEntry(operation.entry);
      this.host.emitDeferredQueueChange(
        "promoted",
        operation.entry.message.tempId,
      );
    } else
      this.host.emitDeferredQueueChange(
        "queued",
        operation.entry.message.tempId,
      );
    if (this.host.lifecycle.state.type === "idle" && !operation.failed)
      void this.host.transitionToIdle();
  }
}
