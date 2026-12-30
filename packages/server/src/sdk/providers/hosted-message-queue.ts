import {
  apiInputIds,
  type AgentMessageQueue,
  carriesTempId,
  withJoinedParts,
} from "../messageQueue.js";
import type { UserMessage } from "../types.js";
import type { ProviderSessionReadyMetadata } from "./provider-session-protocol.js";

/**
 * Hono's proxy for a Provider Host worker's `MessageQueue`: pushes and
 * removals go to the worker, and the worker reports its depth and what it
 * yielded.
 */
export class HostedMessageQueue implements AgentMessageQueue {
  private pending: UserMessage[] = [];
  private remoteDepth: number;
  reportsTakenInputs = false;
  private yieldedListeners = new Set<(messages: UserMessage[]) => void>();
  private pushRejectedListeners = new Set<
    (message: UserMessage, error: string) => void
  >();
  private readonly apiInputs = new Set<string>();
  private readonly nativeSteers = new Map<string, UserMessage>();
  /** Disjoint negative request ids so legacy workers echo them on queuePush error. */
  private nextPushId = -1;
  private readonly pushIdByUuid = new Map<string, number>();
  private readonly uuidByPushId = new Map<number, string>();

  constructor(
    initialDepth: number,
    private readonly send: (message: unknown) => void,
    private readonly rpc: <T>(method: string, args?: unknown[]) => Promise<T>,
    private readonly assertAdmission?: () => void,
    private readonly capabilities: Pick<
      ProviderSessionReadyMetadata["capabilities"],
      "queueHold" | "queueReplace" | "consumerIdle" | "steerConsumptionReported"
    > = {},
  ) {
    this.remoteDepth = initialDepth;
  }

  setConfigurationInputHeld(held: boolean): void {
    if (this.capabilities.queueHold) this.notify({ type: "queueHold", held });
  }

  onConsumerIdle(): void {
    if (this.capabilities.consumerIdle) this.notify({ type: "consumerIdle" });
  }

  /**
   * A notice the worker does without when its controller is gone: it drops
   * a configuration hold on detach, and its next controller reports idle
   * on activation.
   */
  private notify(message: unknown): void {
    try {
      this.send(message);
    } catch {
      // Detached or disconnected.
    }
  }

  push(message: UserMessage): number {
    this.trackSteer(message);
    this.remoteDepth = Math.max(this.remoteDepth, this.pending.length);
    const id = this.nextPushId--;
    if (message.uuid) {
      this.pushIdByUuid.set(message.uuid, id);
      this.uuidByPushId.set(id, message.uuid);
    }
    this.send({ type: "queuePush", id, message });
    return this.remoteDepth;
  }

  trackSteer(message: UserMessage): void {
    this.assertAdmission?.();
    this.pending.push(message);
  }

  drain(): UserMessage[] {
    const drained = this.pending.splice(0);
    this.clearPushIds(drained);
    this.remoteDepth = 0;
    void this.rpc<UserMessage[]>("drainQueue").catch(() => {});
    return drained;
  }

  async drainAsync(): Promise<UserMessage[]> {
    // One sent while the worker answers reaches it after the drain.
    const drained = new Set(this.pending);
    const remote = await this.rpc<UserMessage[]>("drainQueue");
    this.pending = this.pending.filter((message) => !drained.has(message));
    this.clearPushIds([...drained]);
    this.remoteDepth = this.pending.length;
    return withJoinedParts(remote, [...drained]);
  }

  removeByTempId(tempId: string): UserMessage[] {
    const removed = this.pending.filter((message) =>
      carriesTempId(message, tempId),
    );
    this.pending = this.pending.filter((message) => !removed.includes(message));
    this.clearPushIds(removed);
    this.send({ type: "removeQueued", tempId });
    return removed;
  }

  findUnread(tempId: string): UserMessage | undefined {
    return this.pending.find((message) => carriesTempId(message, tempId));
  }

  async replaceUnread(
    message: UserMessage,
    rest?: UserMessage,
  ): Promise<boolean> {
    const tempId = message.tempId ?? message.tempIds?.[0];
    if (!this.capabilities.queueReplace) {
      // An older worker does not say whether it still had the message, so the
      // rest of a joined one could be lost or read twice.
      if (rest || !tempId) return false;
      return this.removeByTempId(tempId).length > 0;
    }
    // The worker may report `rest` read before it answers.
    if (rest) this.pending.splice(this.pending.indexOf(message) + 1, 0, rest);
    let gone = rest;
    try {
      const replaced = await this.rpc<boolean>("replaceQueued", [
        message.uuid,
        rest ?? null,
      ]);
      if (replaced) gone = message;
      return replaced;
    } finally {
      this.pending = this.pending.filter((candidate) => candidate !== gone);
      if (gone) this.clearPushIds([gone]);
    }
  }

  /** Take over what the worker knew before this controller attached. */
  applyAttached(state: Record<string, unknown>): void {
    this.updateDepth(Number(state.queueDepth ?? 0));
    this.reportsTakenInputs = state.reportsTakenInputs === true;
  }

  updateDepth(depth: number): void {
    this.remoteDepth = Math.max(0, depth);
  }

  removeAccepted(uuids: string[]): void {
    const removed = new Set(uuids);
    for (const uuid of uuids) {
      this.nativeSteers.delete(uuid);
      this.forgetPushUuid(uuid);
    }
    this.pending = this.pending.filter(
      (message) => !message.uuid || !removed.has(message.uuid),
    );
  }

  /**
   * A steer the worker's provider reports consumed through its queue's
   * yield once it is (Antigravity, at the prompt's end), kept apart from
   * `pending` so a drain never sends it again. Bounded; oldest dropped.
   */
  awaitNativeSteer(message: UserMessage): void {
    if (!this.capabilities.steerConsumptionReported || !message.uuid) return;
    this.nativeSteers.set(message.uuid, message);
    for (const uuid of this.nativeSteers.keys()) {
      if (this.nativeSteers.size <= 64) break;
      this.nativeSteers.delete(uuid);
    }
  }

  notifyYielded(uuids: string[]): void {
    const yielded = new Set(uuids);
    const messages = this.pending.filter(
      (message) => message.uuid && yielded.has(message.uuid),
    );
    for (const uuid of uuids) {
      const steer = this.nativeSteers.get(uuid);
      if (!steer) continue;
      this.nativeSteers.delete(uuid);
      messages.push(steer);
    }
    if (messages.length === 0) return;
    this.clearPushIds(messages);
    for (const message of messages) {
      for (const id of apiInputIds(message)) {
        this.apiInputs.add(id);
        while (this.apiInputs.size > 512)
          this.apiInputs.delete(this.apiInputs.values().next().value!);
      }
    }
    for (const listener of this.yieldedListeners) listener(messages);
  }

  hasYieldedApiInput(id: string) {
    return this.apiInputs.has(id);
  }
  subscribeYielded(listener: (messages: UserMessage[]) => void): () => void {
    this.yieldedListeners.add(listener);
    return () => this.yieldedListeners.delete(listener);
  }

  subscribePushRejected(
    listener: (message: UserMessage, error: string) => void,
  ): () => void {
    this.pushRejectedListeners.add(listener);
    return () => this.pushRejectedListeners.delete(listener);
  }

  /**
   * Correlate an error echoed by an older incumbent worker (`rpcResult` with
   * the numeric `id` sent on `queuePush`) to the exact pushed message.
   */
  rejectPushById(pushId: number, error: string): UserMessage | undefined {
    const uuid = this.uuidByPushId.get(pushId);
    if (!uuid) return undefined;
    return this.rejectPendingPush(uuid, error);
  }

  /** Handle a worker-side refusal of a previously pushed message by uuid. */
  rejectPendingPush(
    uuid: string | undefined,
    error: string,
  ): UserMessage | undefined {
    if (!uuid) return undefined;
    this.forgetPushUuid(uuid);
    const index = this.pending.findIndex((message) => message.uuid === uuid);
    if (index < 0) return undefined;
    const [rejected] = this.pending.splice(index, 1);
    if (!rejected) return undefined;
    this.remoteDepth = Math.min(this.remoteDepth, this.pending.length);
    for (const listener of [...this.pushRejectedListeners]) {
      listener(rejected, error);
    }
    return rejected;
  }

  private clearPushIds(messages: readonly UserMessage[]): void {
    for (const message of messages) {
      if (message.uuid) this.forgetPushUuid(message.uuid);
    }
  }

  private forgetPushUuid(uuid: string): void {
    const pushId = this.pushIdByUuid.get(uuid);
    if (pushId !== undefined) {
      this.pushIdByUuid.delete(uuid);
      this.uuidByPushId.delete(pushId);
    }
  }

  get depth(): number {
    return this.remoteDepth;
  }
}
