import { randomUUID } from "node:crypto";
import type { PermissionMode } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type {
  PersistedSessionQueuedMessage,
  SessionQueuePersistenceService,
} from "../services/SessionQueuePersistenceService.js";
import {
  type DeferredQueueEntry,
  hasPatientQueueIntent,
} from "./deferred-queue-entries.js";
import type { ProcessIdentity } from "./process-lifecycle-state.js";

/** The session a queued row must restore, read when each row is written. */
export interface PatientQueueSession extends ProcessIdentity {
  readonly requestedModel: string | undefined;
  readonly serviceTier: string | undefined;
  readonly permissionMode: PermissionMode;
}

/**
 * Keeps durable copies of one process's patient queue entries. Writes run one
 * at a time in call order, so a later delete never loses to an earlier save.
 */
export class PatientQueuePersistence {
  private tail: Promise<void> = Promise.resolve();

  constructor(
    private readonly identity: PatientQueueSession,
    private readonly service: SessionQueuePersistenceService | undefined,
  ) {}

  get enabled(): boolean {
    return this.service !== undefined;
  }

  async waitForIdle(): Promise<void> {
    await this.tail;
  }

  /** Release the durable row of an entry that never entered the queue. */
  deleteRecoveredItem(persistedQueueId: string): void {
    this.enqueue(
      async () => {
        await this.service?.deleteItem(persistedQueueId);
      },
      {
        action: "delete",
        reason: "promoted",
        persistedQueueIds: [persistedQueueId],
      },
    );
  }

  /** Delete a row now, reporting failure to the caller. */
  deleteItem(persistedQueueId: string): Promise<unknown> | undefined {
    return this.service?.deleteItem(persistedQueueId);
  }

  /**
   * Save entries as paused for the next server, then let the owner release
   * them. Returns how many were saved: all, or none after a failed write.
   */
  async preserveForRestart(
    entries: DeferredQueueEntry[],
    releaseEntries: (entries: ReadonlySet<DeferredQueueEntry>) => void,
  ): Promise<number> {
    for (const entry of entries) {
      if (!entry.persistedQueueId) {
        this.persistEntry(entry);
      }
    }

    const pausedAt = new Date().toISOString();
    const preserve = this.tail.then(async () => {
      for (const entry of entries) {
        const item = this.toPersistedItem(
          entry,
          "paused-after-restart",
          pausedAt,
        );
        if (!item) {
          throw new Error("Failed to serialize patient queue entry");
        }
        await this.service?.upsertItem(item);
      }
    });

    this.tail = preserve.then(
      () => undefined,
      () => undefined,
    );

    try {
      await preserve;
    } catch (error) {
      getLogger().warn(
        {
          event: "patient_queue_preserve_failed",
          sessionId: this.identity.sessionId,
          processId: this.identity.id,
          projectId: this.identity.projectId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to preserve patient queued-message state for restart",
      );
      return 0;
    }

    releaseEntries(new Set(entries));
    await this.tail;
    return entries.length;
  }

  private enqueue(
    action: () => Promise<void>,
    context: Record<string, unknown>,
  ): void {
    this.tail = this.tail.then(action, action).catch((error) => {
      getLogger().warn(
        {
          event: "patient_queue_persistence_failed",
          sessionId: this.identity.sessionId,
          processId: this.identity.id,
          projectId: this.identity.projectId,
          ...context,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to persist patient queued-message state",
      );
    });
  }

  persistEntry(entry: DeferredQueueEntry): void {
    if (!this.service || !hasPatientQueueIntent(entry)) {
      return;
    }

    const item = this.toPersistedItem(entry, "queued");
    if (!item) return;

    this.enqueue(
      async () => {
        await this.service?.upsertItem(item);
      },
      { action: "upsert", persistedQueueId: item.id },
    );
  }

  private toPersistedItem(
    entry: DeferredQueueEntry,
    status: PersistedSessionQueuedMessage["status"],
    updatedAt = entry.timestamp,
  ): PersistedSessionQueuedMessage | null {
    if (!this.service || !hasPatientQueueIntent(entry)) {
      return null;
    }

    const id = entry.persistedQueueId ?? randomUUID();
    entry.persistedQueueId = id;
    const createdAt =
      entry.message.metadata?.serverReceivedAt ?? entry.timestamp;
    const source = entry.message.tempId
      ? { tempId: entry.message.tempId }
      : undefined;
    const mode = entry.message.mode ?? this.identity.permissionMode;
    return {
      id,
      sessionId: this.identity.sessionId,
      projectId: this.identity.projectId,
      projectPath: this.identity.projectPath,
      provider: this.identity.provider,
      ...(this.identity.requestedModel
        ? { model: this.identity.requestedModel }
        : {}),
      ...(this.identity.serviceTier
        ? { serviceTier: this.identity.serviceTier }
        : {}),
      ...(mode ? { mode } : {}),
      kind: "patient",
      message: entry.message,
      createdAt,
      updatedAt,
      queuedAt: entry.timestamp,
      status,
      ...(source ? { source } : {}),
    };
  }

  deleteEntries(
    entries: DeferredQueueEntry[],
    reason: "cancelled" | "promoted",
  ): void {
    if (!this.service) {
      return;
    }
    const ids = entries
      .filter(hasPatientQueueIntent)
      .map((entry) => entry.persistedQueueId)
      .filter((id): id is string => Boolean(id));
    if (ids.length === 0) {
      return;
    }

    this.enqueue(
      async () => {
        for (const id of ids) {
          await this.service?.deleteItem(id);
        }
      },
      { action: "delete", reason, persistedQueueIds: ids },
    );
  }
}
