import { randomUUID } from "node:crypto";
import type {
  SessionQueuedMessageSummary,
  SessionQueuedYaCommand,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { ProviderRetentionSnapshot, UserMessage } from "../sdk/types.js";
import {
  type DeferredQueueEntry,
  compactionGateFor,
  deliversAtTurnEnd,
  hasPatientQueueIntent,
  isCompactionGateOpen,
  patientPatienceMsForEntry,
  toSteeredMessage,
  usesPatientDeliveryPath,
  withoutCompactionHeldPatientTail,
} from "./deferred-queue-entries.js";
import {
  deferredComposeAnchors,
  joinGroups,
  leadingJoinGroup,
  senderGroups,
} from "./deferred-delivery-groups.js";
import { summarizeDeferredEntry } from "./deferred-queue-summary.js";
import {
  type DeferredDeliveryOptions,
  resolveDeferredDelivery,
} from "./deferredDeliverySettings.js";
import {
  DeliveryDeadlineTimer,
  earlierFromSender,
  entriesDueForSteering,
  REFUSED_RETRY_MS,
  takenAlongBySends,
  withDeadline,
} from "./delivery-deadlines.js";
import type { ConfigurationHold } from "./configurationHold.js";
import {
  isOrderedSend,
  isSend,
  leadingSends,
  waitsBehindHeldSends,
  withoutSendsBehindCompaction,
} from "./held-sends.js";
import { PendingYaCommands } from "./pending-ya-commands.js";
import type { ProcessIdentity } from "./process-lifecycle-state.js";
import type { InputDeliveryResult } from "./process-input-delivery.js";
import {
  forgetUserSteer,
  isComposerSteer,
  queuedForComposerSteer,
  markSteered,
} from "./user-steers.js";
import {
  type QueuedCompactionHost,
  QueuedCompactionRun,
} from "./queued-compaction-run.js";

/** What the queue reads from, and asks of, the process it feeds. */
export interface ProcessDeferredQueueHost
  extends Pick<
    QueuedCompactionHost,
    | "lifecycle"
    | "admission"
    | "delivery"
    | "persistence"
    | "messageQueue"
    | "runProviderCommandFn"
    | "transitionToIdle"
  > {
  readonly identity: ProcessIdentity;
  readonly configurationHold: Pick<ConfigurationHold, "active">;
  readonly deferredDelivery: DeferredDeliveryOptions | undefined;
  getProviderRetentionSnapshot(): ProviderRetentionSnapshot;
  isRetainingProviderWork(): boolean;
  /** Ends a turn that waited for a steer which no longer needs one. */
  releaseHeldTurnBoundary(): void;
  /** Needle of the assistant output a sender had last seen. */
  lastSeenAssistantHead(): string | undefined;
  continueAfterTurnBoundary(): void;
}

/**
 * Input held by YA until its delivery boundary: the end of a turn, a verified
 * quiet interval, or a compaction ahead of it. Entries stay editable until
 * they are handed to the provider.
 */
export class ProcessDeferredQueue {
  readonly compaction: QueuedCompactionRun;
  readonly yaCommands: PendingYaCommands;

  /** Deferred message queue — messages queued while agent is in-turn, auto-sent when turn ends */
  private entries: DeferredQueueEntry[] = [];

  /** Patient entry whose pending compaction gate last held a delivery. */
  private dueCompactionGateEntry: DeferredQueueEntry | null = null;

  private readonly deadlines = new DeliveryDeadlineTimer(() =>
    this.steerDueEntries(),
  );

  /** Entries in a steer that the turn has not answered; still durable. */
  private unanswered: DeferredQueueEntry[] = [];

  private steeringInOrder = false;

  /** Recently promoted groups kept briefly so a rejected worker push can restore them. */
  private recentlyPromoted = new Map<string, DeferredQueueEntry[]>();

  constructor(private readonly host: ProcessDeferredQueueHost) {
    const queue = this;
    this.compaction = new QueuedCompactionRun({
      // agy runs instructions as a turn after its checkpoint. A bare
      // compact (including /new-task) must complete out of band.
      acceptsCompactAsText: (argument) =>
        host.identity.provider !== "codex" &&
        (host.identity.provider !== "antigravity" || !!argument.trim()),
      lifecycle: host.lifecycle,
      admission: host.admission,
      delivery: host.delivery,
      persistence: host.persistence,
      messageQueue: host.messageQueue,
      runProviderCommandFn: host.runProviderCommandFn,
      transitionToIdle: () => host.transitionToIdle(),
      get blocksInput() {
        return queue.compactionBlocksInput;
      },
      get queueDepth() {
        return host.messageQueue.depth;
      },
      emitDeferredQueueChange: (reason, tempId) =>
        this.emitChange(reason, tempId),
      removeEntry: (entry) => {
        this.entries = this.entries.filter((candidate) => candidate !== entry);
      },
    });
    this.yaCommands = new PendingYaCommands({
      get userTurnVersion() {
        return host.delivery.userTurnVersion;
      },
      emitDeferredQueueChange: (reason, tempId, yaCommand) =>
        this.emitChange(reason, tempId, yaCommand),
      onLastCommandCompleted: () => {
        if (
          host.lifecycle.state.type === "idle" &&
          !host.isRetainingProviderWork()
        ) {
          host.continueAfterTurnBoundary();
        }
      },
    });
  }

  /** Everything clients see waiting, YA's own commands included. */
  get depth(): number {
    return this.entries.length + this.yaCommands.size;
  }

  /** Reservation includes failed work until the user cancels it safely. */
  get compactionBlocksInput(): boolean {
    return (
      this.compaction.active ||
      this.entries.some(
        (entry) => entry.compact && entry.compact.state !== "pending",
      )
    );
  }

  /** Durable ids of input that the turn may already have taken. */
  get unansweredQueueIds(): string[] {
    return this.unanswered.flatMap(
      ({ persistedQueueId }) => persistedQueueId ?? [],
    );
  }

  /**
   * Get a summary of the live deferred queue for canonical server projection.
   */
  getSummary(): SessionQueuedMessageSummary[] {
    const deferred = this.entries.map((entry) =>
      summarizeDeferredEntry(entry, !this.compaction.isRunning(entry)),
    );
    return [...deferred, ...this.yaCommands.summaries()];
  }

  /** Empty the queue into the turn that follows an interrupt. */
  drainForInterrupt(): UserMessage[] {
    const deferredEntries = this.entries;
    const deferredDrained = deferredEntries.map((e) => e.message);
    this.entries = [];
    this.host.persistence.deleteEntries(deferredEntries, "promoted");
    this.emitChange("promoted");
    return deferredDrained;
  }

  hasPatientMessages(): boolean {
    // A held compaction gate keeps the session too: its item is waiting on
    // YA, not on the provider's turn end.
    return this.entries.some(
      (entry) =>
        usesPatientDeliveryPath(entry, this.host.identity.provider) ||
        !!entry.compact ||
        !isCompactionGateOpen(entry),
    );
  }

  hasVolatileMessages(): boolean {
    return this.entries.some((entry) => !hasPatientQueueIntent(entry));
  }

  preserveForRestart(): Promise<number> {
    if (!this.host.persistence.enabled || this.compactionBlocksInput)
      return Promise.resolve(0);
    const entries = this.entries.filter(
      (entry) =>
        hasPatientQueueIntent(entry) &&
        (!entry.compact || entry.compact.state === "pending"),
    );
    if (entries.length === 0) return Promise.resolve(0);
    return this.host.persistence.preserveForRestart(entries, (preserved) => {
      this.entries = this.entries.filter((entry) => !preserved.has(entry));
      this.emitChange();
    });
  }

  queueMessage(
    message: UserMessage,
    options?: { allowSteer?: boolean; composeAnchor?: string | null },
  ): InputDeliveryResult {
    if (
      message.queuedCompact ||
      this.compactionBlocksInput ||
      this.host.configurationHold.active ||
      waitsBehindHeldSends(message, this.entries)
    ) {
      return this.deferMessage(message);
    }
    if (
      message.metadata?.turnEffort &&
      this.host.lifecycle.state.type !== "idle"
    ) {
      return this.deferMessage({
        ...message,
        metadata: {
          ...message.metadata,
          deliveryIntent: "deferred",
          steerNow: undefined,
        },
      });
    }
    const inputError = this.host.admission.rejectionError();
    if (inputError) return { success: false, error: inputError };
    const acceptedMessage = this.host.delivery.acceptRecapResumeSignal(message);
    if (
      options?.allowSteer !== false &&
      isComposerSteer(message) &&
      this.host.lifecycle.state.type !== "idle" &&
      this.host.delivery.canSteer
    ) {
      const queued = this.queuedForSteer();
      if (queued.length > 0 || this.host.delivery.steerMustWait)
        return this.steerWithQueued(acceptedMessage, queued);
    }
    return this.host.delivery.queuePreparedMessage(
      this.host.delivery.prepareProviderMessage(
        acceptedMessage,
        options?.composeAnchor,
      ),
      { allowSteer: options?.allowSteer },
    );
  }

  /** The queue is shown by time, which input resumed after a restart keeps. */
  private sortAsShown(): void {
    this.entries = [...this.entries].sort((a, b) =>
      a.timestamp.localeCompare(b.timestamp),
    );
  }

  /** Queued input that goes ahead of a composer Steer sent now. */
  private queuedForSteer(): DeferredQueueEntry[] {
    this.sortAsShown();
    const { composerSteerTakes } = resolveDeferredDelivery(
      this.host.deferredDelivery,
    );
    const taken = queuedForComposerSteer(this.entries, composerSteerTakes);
    return this.entries.filter(
      (entry) => entry.userSteer || taken.includes(entry),
    );
  }

  /** Steer queued entries and then this message, joined where they can be. */
  private steerWithQueued(
    message: UserMessage,
    queued: DeferredQueueEntry[],
  ): InputDeliveryResult {
    const entry = this.newEntry(message);
    this.entries.push(entry);
    const { steered, error } = this.steerAsUser([...queued, entry]);
    if (error !== undefined && steered === 0) {
      this.entries = this.entries.filter((candidate) => candidate !== entry);
      return { success: false, error };
    }
    // Input that shares no turn with it, or an unanswered steer, goes first.
    if (this.entries.includes(entry)) this.emitChange("queued", message.tempId);
    return { success: true, position: 0 };
  }

  /** Steer entries now because a person asked; what must wait follows. */
  private steerAsUser(entries: DeferredQueueEntry[]): {
    steered: number;
    error?: string;
  } {
    const { combineSteered } = resolveDeferredDelivery(
      this.host.deferredDelivery,
    );
    markSteered(entries, this.host.delivery.permissionMode, combineSteered);
    const result = this.steerInOrder(entries);
    if (result.steered === 0 && result.error !== undefined)
      for (const entry of entries) forgetUserSteer(entry);
    return result;
  }

  /**
   * Send a message now without passing its sender's own queued input: earlier
   * entries go first, in order, by the same lane. What cannot go yet waits in
   * this queue under a deadline that has already passed.
   */
  queueMessageInSenderOrder(message: UserMessage): InputDeliveryResult {
    const earlier = earlierFromSender(message, this.entries, this.dueAtTurnEnd);
    if (
      earlier?.length === 0 &&
      !this.host.delivery.steerMustWait &&
      !this.holdsAllInput
    )
      return this.queueMessage(message);
    const deferred = this.deferMessage(withDeadline(message, Date.now()), {
      promoteIfReady: !earlier?.length,
    });
    if (!deferred.deferred) return deferred;
    // A deadline acts only in a turn, so at rest the first of these starts one.
    if (
      earlier?.length &&
      this.host.lifecycle.state.type === "idle" &&
      !this.holdsAllInput
    ) {
      // Empty if a subscriber cancelled the message as it was announced.
      const along = takenAlongBySends(this.entries, this.dueAtTurnEnd);
      this.steerInOrder(earlier.filter((entry) => along.has(entry)));
    }
    this.steerDueEntries();
    return deferred;
  }

  private readonly dueAtTurnEnd = (entry: DeferredQueueEntry): boolean =>
    deliversAtTurnEnd(
      entry,
      this.host.identity.provider,
      this.host.getProviderRetentionSnapshot().retained,
    );

  private get holdsAllInput(): boolean {
    return this.compactionBlocksInput || this.host.configurationHold.active;
  }

  /** Deadlines count only while a turn can take input. */
  observeStateChange(): void {
    this.planDeadlines();
  }

  /** Input that waited for a steer's outcome can follow it now. */
  observeSteerSettled(): void {
    this.releaseUnanswered();
    this.steerDueEntries();
  }

  /** Drop the durable copies of steered input once the provider has read it. */
  private releaseUnanswered(): void {
    // A detaching or ended owner answers for no one: the next owner finds these.
    if (
      this.host.delivery.steerUnsettled ||
      this.host.admission.rejectionError()
    )
      return;
    this.host.persistence.deleteEntries(this.unanswered, "promoted");
    this.unanswered = [];
  }

  private planDeadlines(after?: number): void {
    if (
      this.host.lifecycle.state.type === "in-turn" &&
      this.host.delivery.canSteer &&
      !this.host.admission.rejectionError()
    )
      this.deadlines.plan(this.entries, after);
    else this.deadlines.clear();
  }

  private steerDueEntries(): void {
    const now = Date.now();
    this.planDeadlines(now);
    if (
      this.host.lifecycle.state.type !== "in-turn" ||
      !this.host.delivery.canSteer ||
      this.holdsAllInput ||
      this.host.admission.rejectionError()
    )
      return;
    const due = entriesDueForSteering(this.entries, now, this.dueAtTurnEnd);
    if (due.length === 0) return;
    const { steered } = this.steerInOrder(due);
    // Input that could not be handed over is tried again later.
    this.planDeadlines(now);
    if (steered === 0) return;
    getLogger().info(
      {
        event: "delivery_deadline_steered",
        sessionId: this.host.identity.sessionId,
        due: due.length,
        steered,
      },
      "Steered queued input whose delivery deadline passed",
    );
  }

  /**
   * Add a message to the deferred queue.
   * Deferred messages are held server-side and auto-sent when the agent reaches
   * a safe delivery boundary. Idle processes can accept the message
   * immediately; active turns keep the message editable until a later boundary
   * such as a completed tool call or turn completion.
   */
  deferMessage(
    message: UserMessage,
    options?: {
      promoteIfReady?: boolean;
      persistedQueueId?: string;
      timestamp?: string;
    },
  ): {
    success: boolean;
    deferred: boolean;
    promoted?: boolean;
    position?: number;
    error?: string;
  } {
    const inputError = this.host.admission.rejectionError();
    if (inputError) {
      return { success: false, deferred: false, error: inputError };
    }
    const acceptedMessage = this.host.delivery.acceptRecapResumeSignal(message);
    if (acceptedMessage.queuedCompact)
      acceptedMessage.tempId ??= `compact-${randomUUID()}`;
    const { retained } = this.host.getProviderRetentionSnapshot();
    const canPromoteIfReady = !!(
      options?.promoteIfReady &&
      // Patient input waits for retained work or its own quiet interval.
      deliversAtTurnEnd({ message }, this.host.identity.provider, retained) &&
      // A compact-first item must reach its delivery boundary through the
      // queue so the Supervisor can evaluate usage before it is sent.
      !acceptedMessage.queuedCompact &&
      !this.compactionBlocksInput &&
      !this.host.configurationHold.active &&
      // Deferred input never overtakes a deferred compaction that has not
      // started yet; patient compactions keep their own, later boundary. A
      // Send waits behind either kind.
      !this.entries.some(
        (entry) =>
          entry.compact &&
          (isSend(acceptedMessage) ||
            deliversAtTurnEnd(entry, this.host.identity.provider, retained)),
      ) &&
      !compactionGateFor(acceptedMessage) &&
      this.host.lifecycle.state.type === "idle"
    );
    if (canPromoteIfReady) {
      const result = this.queueMessage(acceptedMessage);
      if (!result.success) {
        return {
          deferred: false,
          success: false,
          error: result.error ?? "Failed to queue message",
        };
      }
      // A recovered entry promoted straight through never enters the
      // deferred queue, so release its durable row here; nothing else will.
      const persistedQueueId = options?.persistedQueueId;
      if (persistedQueueId) {
        this.host.persistence.deleteRecoveredItem(persistedQueueId);
      }
      this.emitChange("promoted", acceptedMessage.tempId);
      return {
        success: true,
        deferred: false,
        promoted: true,
        position: result.position,
      };
    }

    const entry = this.newEntry(acceptedMessage, options);
    this.entries.push(entry);
    this.host.persistence.persistEntry(entry);
    this.emitChange("queued", acceptedMessage.tempId);
    if (
      acceptedMessage.queuedCompact &&
      options?.promoteIfReady !== false &&
      this.host.lifecycle.state.type === "idle"
    ) {
      this.promoteDeferredAfterCompactionGate();
    }
    return { success: true, deferred: true };
  }

  private newEntry(
    message: UserMessage,
    options?: { persistedQueueId?: string; timestamp?: string },
  ): DeferredQueueEntry {
    const lastSeenHead = this.host.lastSeenAssistantHead();
    const compactionGate = compactionGateFor(message);
    return {
      message,
      timestamp: options?.timestamp ?? new Date().toISOString(),
      ...(lastSeenHead ? { lastSeenHead } : {}),
      ...(options?.persistedQueueId
        ? { persistedQueueId: options.persistedQueueId }
        : {}),
      ...(compactionGate ? { compactionGate } : {}),
      ...(message.queuedCompact
        ? { compact: { state: "pending" as const } }
        : {}),
    };
  }

  /**
   * Cancel a deferred message by its tempId.
   */
  cancelDeferredMessage(tempId: string): boolean {
    const index = this.entries.findIndex(
      (entry) => entry.message.tempId === tempId,
    );
    if (index === -1) return false;
    const entry = this.entries[index]!;
    if (this.compaction.isRunning(entry)) return false;
    const [removed] = this.entries.splice(index, 1);
    if (removed) {
      this.host.delivery.settleNote(removed.message, false);
      this.host.persistence.deleteEntries([removed], "cancelled");
    }
    this.emitChange("cancelled", tempId);
    if (removed?.compact) {
      if (this.host.lifecycle.state.type === "idle")
        void this.host.transitionToIdle();
      else {
        this.steerReleasedSends();
        this.steerDueEntries();
      }
    }
    return true;
  }

  /**
   * Remove all deferred messages so they can be handed to a replacement
   * process after this process is hard-aborted.
   */
  drainDeferredMessages(
    reason: "cancelled" | "promoted" = "promoted",
  ): UserMessage[] {
    if (this.entries.length === 0) {
      return [];
    }

    const drainedEntries = this.entries;
    const drained = drainedEntries
      .filter((entry) => !entry.compact || entry.compact.state === "pending")
      .map((entry) => entry.message);
    const firstTempId = drained[0]?.tempId;
    this.entries = [];
    this.host.persistence.deleteEntries(drainedEntries, reason);
    this.emitChange(reason, firstTempId);
    return drained;
  }

  /**
   * Remove user messages that YA accepted but the provider has not processed.
   * This includes messages in the direct provider queue as well as editable
   * deferred messages.
   */
  async drainPendingUserMessages(
    reason: "cancelled" | "promoted" = "promoted",
  ): Promise<UserMessage[]> {
    const queuedMessages = this.host.messageQueue.drainAsync
      ? await this.host.messageQueue.drainAsync()
      : this.host.messageQueue.drain();
    // A held turn end stays held: the caller stops this process and moves its
    // messages, so the session is not idle.
    this.host.delivery.steerHandoff.dequeued(queuedMessages);
    this.releaseUnanswered();
    return [...queuedMessages, ...this.drainDeferredMessages(reason)];
  }

  /**
   * Re-publish the queue projection to live subscribers. Used when a
   * server-owned entry outside this process (the `/clearloop` job) changes,
   * since the transport re-queries the canonical projection on this event.
   */
  notifyQueueProjectionChanged(yaCommand?: SessionQueuedYaCommand): void {
    this.host.lifecycle.emit({
      type: "deferred-queue",
      reason: "queued",
      yaCommand,
      republished: true,
    });
  }

  /** Signal that subscribers should publish the canonical deferred queue state. */
  private emitChange(
    reason?: "queued" | "cancelled" | "promoted",
    tempId?: string,
    yaCommand?: SessionQueuedYaCommand,
  ): void {
    this.planDeadlines();
    this.host.lifecycle.emit({
      type: "deferred-queue",
      reason,
      tempId,
      yaCommand,
    });
  }

  /**
   * Promote deferred messages that may run after the completed turn.
   * Returns true when at least one message was accepted by the direct queue.
   *
   * One join group is promoted per delivery boundary. With the default join
   * window of 0 that is exactly one verbatim deferred turn — N queued
   * "proceed"-style messages get N work slices. A non-zero window joins
   * consecutively-composed turns into one `--------`-separated provider turn.
   */
  promoteEligibleDeferredAfterTurn(): boolean {
    if (
      this.compactionBlocksInput ||
      this.host.configurationHold.active ||
      this.entries.length === 0
    ) {
      return false;
    }

    const unheld = withoutSendsBehindCompaction(this.entries);
    const takenAlong = takenAlongBySends(unheld, this.dueAtTurnEnd);
    // What a person chose to steer waits for no quiet interval or compaction.
    const sent = (entry: DeferredQueueEntry) =>
      takenAlong.has(entry) || entry.userSteer !== undefined;
    const due = unheld.filter(
      (entry) => sent(entry) || this.dueAtTurnEnd(entry),
    );
    const { deliverable, held } = withoutCompactionHeldPatientTail(
      due.filter((entry) => !entry.userSteer),
    );
    const eligible = due.filter(
      (entry) => sent(entry) || deliverable.includes(entry),
    );
    this.noteDueCompactionGate(held);
    if (eligible.length === 0) {
      return false;
    }

    const { joinWindowSeconds } = resolveDeferredDelivery(
      this.host.deferredDelivery,
    );
    if (eligible[0]?.compact) return this.compaction.start(eligible[0]);
    const compactIndex = eligible.findIndex((entry) => entry.compact);
    const next = compactIndex < 0 ? eligible : eligible.slice(0, compactIndex);
    const joined = leadingJoinGroup(next, joinWindowSeconds);
    const sends = senderGroups(leadingSends(next))[0] ?? [];
    return this.deliverDeferredGroup(
      sends.length > joined.length ? sends : joined,
      { allowSteer: false },
    );
  }

  /**
   * Sends freed inside a running turn steer into it, as when first sent, but
   * behind any steer that still waits. Those that follow their sender's other
   * input go with it, by their deadline.
   */
  private steerReleasedSends(): void {
    if (this.compactionBlocksInput || this.host.configurationHold.active)
      return;
    const sends = withoutSendsBehindCompaction(this.entries).filter(
      ({ message }) => isSend(message) && !isOrderedSend(message),
    );
    for (const group of senderGroups(sends)) {
      if (this.host.delivery.canSteer)
        markSteered(group, this.host.delivery.permissionMode, true);
      else if (!this.deliverDeferredGroup(group, {})) break;
    }
  }

  /** Hand queued entries to the provider as one turn, in the given order. */
  private deliverDeferredGroup(
    group: DeferredQueueEntry[],
    options: { allowSteer?: boolean },
  ): boolean {
    const anchors = deferredComposeAnchors(
      group,
      resolveDeferredDelivery(this.host.deferredDelivery),
    );
    const providerMessages = group.map((entry, index) =>
      this.host.delivery.prepareProviderMessage(entry.message, anchors[index]),
    );
    const providerTurn =
      providerMessages.length === 1
        ? providerMessages[0]!
        : this.host.delivery.concatMessages(providerMessages);

    let result: InputDeliveryResult;
    try {
      result = this.host.delivery.queuePreparedMessage(providerTurn, options);
    } catch (error) {
      // The provider's queue is closed. The group stays here, and the turn end
      // that offered it still settles.
      getLogger().warn(
        { err: error, sessionId: this.host.identity.sessionId },
        "Queued input could not be handed to the provider; it stays queued",
      );
      this.host.delivery.revertRejectedPush(providerTurn);
      result = { success: false };
    }
    if (!result.success) {
      this.emitChange("queued", group[0]?.message.tempId);
      return false;
    }

    const promotedEntries = new Set(group);
    this.entries = this.entries.filter((entry) => !promotedEntries.has(entry));
    this.host.persistence.deleteEntries(group, "promoted");
    this.rememberPromoted(providerTurn, group);
    this.emitChange(
      "promoted",
      group.length === 1 ? group[0]!.message.tempId : undefined,
    );
    return true;
  }

  private rememberPromoted(
    providerTurn: UserMessage,
    group: DeferredQueueEntry[],
  ): void {
    const promotionKey = providerTurn.uuid ?? providerTurn.tempId;
    if (!promotionKey) return;
    this.recentlyPromoted.set(promotionKey, group);
    while (this.recentlyPromoted.size > 16) {
      const oldest = this.recentlyPromoted.keys().next().value;
      if (oldest !== undefined) this.recentlyPromoted.delete(oldest);
    }
  }

  /** Clear rollback snapshots once the provider queue confirms consumption. */
  observeYieldedMessages(messages: readonly UserMessage[]): void {
    for (const message of messages) {
      if (message.uuid) this.recentlyPromoted.delete(message.uuid);
      if (message.tempId) this.recentlyPromoted.delete(message.tempId);
    }
    // A refused steer that was taken no longer holds back what follows it.
    this.releaseUnanswered();
    this.planDeadlines();
  }

  /** Undo optimistic delivery and restore input that no provider queue took, if the process is still live. */
  handleRejectedPush(message: UserMessage, error: string): void {
    this.host.delivery.revertRejectedPush(message);
    const requeued =
      this.host.lifecycle.state.type !== "terminated" &&
      !this.host.admission.rejectionError();
    if (requeued) this.requeueRejectedPush(message);
    this.host.releaseHeldTurnBoundary();
    this.host.delivery.notifyApiInputPushRejected(message, error, requeued);
  }

  /** Restore a rejected worker push to the front of the deferred queue. */
  requeueRejectedPush(message: UserMessage): void {
    const restored = this.takePromoted(message);
    const entries: DeferredQueueEntry[] = restored
      ? restored.map((entry) => ({
          ...entry,
          steerRetryAt: Date.now() + REFUSED_RETRY_MS,
          // A durable copy that was not released yet is still its own.
          persistedQueueId: this.unanswered.includes(entry)
            ? entry.persistedQueueId
            : undefined,
        }))
      : [
          {
            message,
            timestamp: new Date().toISOString(),
          },
        ];
    this.unanswered = this.unanswered.filter(
      (entry) => !restored?.includes(entry),
    );
    this.entries.unshift(...entries);
    for (const entry of entries) {
      this.host.persistence.persistEntry(entry);
    }
    // Each is named, so that a client shows it again.
    for (const { message } of entries)
      this.emitChange("queued", message.tempId);
  }

  /** One message of an unread turn was cancelled; `rest` took its place. */
  observeInputReplaced(
    turn: UserMessage,
    cancelledTempId: string,
    rest?: UserMessage,
  ): void {
    const entries = this.takePromoted(turn) ?? [];
    const isCancelled = ({ message }: DeferredQueueEntry) =>
      message.tempId === cancelledTempId;
    const cancelled = entries.filter(isCancelled);
    this.host.persistence.deleteEntries(cancelled, "cancelled");
    this.unanswered = this.unanswered.filter(
      (entry) => !cancelled.includes(entry),
    );
    const kept = entries.filter((entry) => !isCancelled(entry));
    if (rest && kept.length > 0) this.rememberPromoted(rest, kept);
  }

  /** The entries a turn was made of, while its provider has not read it. */
  private takePromoted(turn: UserMessage): DeferredQueueEntry[] | undefined {
    const key = [turn.uuid, turn.tempId].find(
      (id) => id && this.recentlyPromoted.has(id),
    );
    if (!key) return undefined;
    const entries = this.recentlyPromoted.get(key);
    this.recentlyPromoted.delete(key);
    return entries;
  }

  private noteDueCompactionGate(held: DeferredQueueEntry | null): void {
    if (held?.compactionGate?.state === "pending") {
      this.dueCompactionGateEntry = held;
    }
  }

  /**
   * The patient entry a delivery boundary reached but held for its pending
   * compaction gate, with its threshold. Null once the entry left the queue
   * or its gate moved on.
   */
  get dueCompactionGate(): { tempId: string; percent: number } | null {
    const entry = this.dueCompactionGateEntry;
    const percent = entry?.message.metadata?.compactAboveContextPercent;
    if (
      !entry?.message.tempId ||
      percent === undefined ||
      entry.compactionGate?.state !== "pending" ||
      !this.entries.includes(entry)
    ) {
      return null;
    }
    return { tempId: entry.message.tempId, percent };
  }

  /**
   * Move a queued entry's compaction gate. Leaving `pending` also retires it
   * as the due gate; a return to `pending` waits for the next boundary.
   */
  setCompactionGate(
    tempId: string,
    state: "pending" | "compacting" | "failed" | "cleared",
    reason?: string,
  ): boolean {
    const entry = this.entries.find(
      (candidate) => candidate.message.tempId === tempId,
    );
    if (!entry?.compactionGate) return false;
    entry.compactionGate = { state, ...(reason ? { reason } : {}) };
    if (this.dueCompactionGateEntry === entry) {
      this.dueCompactionGateEntry = null;
    }
    this.emitChange("queued", tempId);
    return true;
  }

  /**
   * Turn-end delivery for entries whose compaction gate cleared after the
   * boundary already passed them by, or whose retained work ended. The
   * Supervisor's quiet-interval check owns patient-path entries, and a pending
   * YA command holds everything until it completes and resumes delivery.
   */
  promoteDeferredAfterCompactionGate(): boolean {
    if (
      this.host.lifecycle.state.type !== "idle" ||
      this.host.messageQueue.depth > 0
    )
      return false;
    if (this.yaCommands.has()) return false;
    if (!this.promoteEligibleDeferredAfterTurn()) return false;
    this.host.lifecycle.setState({ type: "in-turn" });
    return true;
  }

  /**
   * Promote patient deferred entries whose own patience window has elapsed
   * since the session became verifiably quiet. Only the leading join group is
   * promoted per call — one verbatim provider turn when the batch window is 0
   * (the common case). Bursting every ripe entry in a single pass would let the
   * provider queue's iterator re-splice them into one `--------`-joined turn,
   * defeating the batch-window setting; instead each promoted turn flips the
   * process back in-turn, and the Supervisor re-arms this check on the next
   * fresh idle boundary so the rest deliver one-per-"fully done" boundary (see
   * observeProcessEvents). Entries still waiting report the shortest remaining
   * wait so the caller can schedule a precise re-check instead of polling.
   */
  promoteEligiblePatientDeferredMessages(options: {
    /** Server-clock ms when the current verified-quiet period began. */
    quietSinceMs: number;
    now?: number;
  }): { promoted: boolean; nextPatienceMsRemaining: number | null } {
    if (
      this.compactionBlocksInput ||
      this.host.configurationHold.active ||
      this.entries.length === 0 ||
      this.host.lifecycle.state.type !== "idle"
    ) {
      return { promoted: false, nextPatienceMsRemaining: null };
    }

    const patientEntries = this.entries.filter((entry) =>
      usesPatientDeliveryPath(entry, this.host.identity.provider),
    );
    if (patientEntries.length === 0) {
      return { promoted: false, nextPatienceMsRemaining: null };
    }

    const now = options.now ?? Date.now();
    const quietMs = Math.max(0, now - options.quietSinceMs);
    const { deliverable: eligible, held } = withoutCompactionHeldPatientTail(
      patientEntries.filter(
        (entry) => patientPatienceMsForEntry(entry) <= quietMs,
      ),
    );
    this.noteDueCompactionGate(held);
    const nextPatienceMsRemaining = patientEntries.reduce<number | null>(
      (min, entry) => {
        const remaining = patientPatienceMsForEntry(entry) - quietMs;
        if (remaining <= 0) return min;
        return min === null ? remaining : Math.min(min, remaining);
      },
      null,
    );

    if (eligible.length === 0) {
      return { promoted: false, nextPatienceMsRemaining };
    }

    // Promote only the leading join group this pass. Compose-time gaps within
    // the window join into one turn; with the default window of 0 that is a
    // single verbatim provider message. The remaining ripe entries are left in
    // the queue and delivered one-per-boundary: queuePreparedMessage flips the
    // process back in-turn for this turn, and when it finishes the Supervisor
    // re-arms this check on the fresh idle boundary (observeProcessEvents). That
    // is what makes "fully done" + "never batch" pop one message at a time.
    const { joinWindowSeconds } = resolveDeferredDelivery(
      this.host.deferredDelivery,
    );
    if (eligible[0]?.compact)
      return {
        promoted: this.compaction.start(eligible[0]),
        nextPatienceMsRemaining,
      };
    const compactIndex = eligible.findIndex((entry) => entry.compact);
    const group = leadingJoinGroup(
      compactIndex < 0 ? eligible : eligible.slice(0, compactIndex),
      joinWindowSeconds,
    );
    const promoted = this.deliverDeferredGroup(group, { allowSteer: false });
    return { promoted, nextPatienceMsRemaining };
  }

  /**
   * Steer a queued entry, and every entry ahead of it, into the session now
   * instead of waiting. They go in queue order, whoever sent them, one each
   * unless the settings combine them. `patientOnly` leaves regular entries in place.
   */
  steerQueuedMessagesThrough(
    tempId: string,
    options?: { patientOnly?: boolean },
  ): {
    success: boolean;
    steered?: number;
    error?: string;
  } {
    this.sortAsShown();
    const targetIndex = this.entries.findIndex(
      (entry) => entry.message.tempId === tempId,
    );
    if (targetIndex === -1) {
      return { success: false, error: "Deferred message not found" };
    }
    const group = this.entries
      .slice(0, targetIndex + 1)
      .filter((entry) => !options?.patientOnly || hasPatientQueueIntent(entry));
    if (this.compactionBlocksInput || group.some((entry) => entry.compact)) {
      return {
        success: false,
        error: "Queued compaction cannot be steered; wait for it to settle",
      };
    }
    if (group.some((entry) => entry.message.metadata?.turnEffort)) {
      return {
        success: false,
        error: "Effort modifiers require a new turn and remain queued",
      };
    }
    const { steered, error } = this.steerAsUser(group);
    if (steered === 0 && error !== undefined) return { success: false, error };
    if (steered < group.length) this.emitChange("queued", tempId);
    return { success: true, steered };
  }

  /**
   * Steer entries so that each reaches the agent after those before it. Where
   * the turn answers every steer, one goes at a time and the rest stay in this
   * queue, durable and cancellable, until that answer. Returns how many went.
   */
  private steerInOrder(entries: DeferredQueueEntry[]): {
    steered: number;
    error?: string;
  } {
    const { joinWindowSeconds } = resolveDeferredDelivery(
      this.host.deferredDelivery,
    );
    // A subscriber that sends in reply to an echo waits for the next check.
    if (this.steeringInOrder) return { steered: 0 };
    this.steeringInOrder = true;
    let steered = 0;
    let error: string | undefined;
    try {
      for (const batch of joinGroups(entries, joinWindowSeconds)) {
        if (this.host.delivery.steerMustWait) break;
        // A subscriber may have cancelled any of these since the last batch.
        const live = batch.filter((entry) => this.entries.includes(entry));
        if (live.length === 0) continue;
        const result = this.steerEntries(live);
        if (!result.success) {
          error = result.error ?? "Failed to steer message";
          break;
        }
        steered += live.length;
      }
    } finally {
      this.steeringInOrder = false;
    }
    return { steered, error };
  }

  /** Hand queued entries to the running turn as one steer. */
  private steerEntries(entries: DeferredQueueEntry[]): InputDeliveryResult {
    const anchors = deferredComposeAnchors(
      entries,
      resolveDeferredDelivery(this.host.deferredDelivery),
    );
    const messages = entries.map((entry, index) =>
      this.host.delivery.prepareProviderMessage(
        toSteeredMessage(entry.message),
        anchors[index],
      ),
    );
    const providerTurn =
      messages.length === 1
        ? messages[0]!
        : this.host.delivery.concatMessages(messages);
    let result: InputDeliveryResult;
    try {
      result = this.host.delivery.queuePreparedMessage(providerTurn);
    } catch (error) {
      this.host.delivery.revertRejectedPush(providerTurn);
      result = {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    if (!result.success) {
      for (const entry of entries)
        entry.steerRetryAt = Date.now() + REFUSED_RETRY_MS;
      return result;
    }
    const sent = new Set(entries);
    this.entries = this.entries.filter((entry) => !sent.has(entry));
    if (this.host.delivery.steerUnsettled) this.unanswered.push(...entries);
    else this.host.persistence.deleteEntries(entries, "promoted");
    this.rememberPromoted(providerTurn, entries);
    this.emitChange(
      "promoted",
      entries.length === 1 ? entries[0]!.message.tempId : undefined,
    );
    return result;
  }
}
