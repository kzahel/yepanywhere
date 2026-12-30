import type { UserMessage } from "../sdk/types.js";

/**
 * Tracks steers that YA accepted but no turn has taken yet, so that a turn
 * ending around one does not read as a finished session. A provider can end
 * the turn first and refuse the steer afterwards, or the reverse; either way
 * the message runs as the next turn.
 */
export class SteerHandoff {
  /** Steers offered to the running turn itself. */
  private readonly unanswered = new Set<string>();
  /** Input that waits in the provider's queue. */
  private readonly queued = new Set<string>();
  /** The queued input that was sent to steer. */
  private readonly queuedSteers = new Set<string>();
  private boundaryHeld = false;

  /** Whether a steer is unanswered, or was queued and is not yet taken. */
  get pending(): boolean {
    return this.unanswered.size > 0 || this.queuedSteers.size > 0;
  }

  offered(uuid: string): void {
    this.unanswered.add(uuid);
  }

  answered(uuid: string): void {
    this.unanswered.delete(uuid);
  }

  /** Call before the queue gets the message, which it may hand on at once. */
  enqueued({ uuid }: UserMessage, isSteer: boolean): void {
    if (!uuid) return;
    this.queued.add(uuid);
    if (isSteer) this.queuedSteers.add(uuid);
  }

  /** Whether this message was sent to steer and waits in the queue. */
  isQueuedSteer({ uuid }: UserMessage): boolean {
    return !!uuid && this.queuedSteers.has(uuid);
  }

  /**
   * The provider took these messages. Queued input begins a turn; a message
   * that was never queued is a steer the provider reports its turn took.
   */
  taken(messages: readonly UserMessage[]): void {
    if (this.dequeued(messages)) this.turnStarted();
  }

  /** The queue no longer holds these messages. Returns whether it held any. */
  dequeued(messages: readonly UserMessage[]): boolean {
    let held = false;
    for (const { uuid } of messages) {
      if (!uuid || !this.queued.delete(uuid)) continue;
      this.queuedSteers.delete(uuid);
      held = true;
    }
    return held;
  }

  /** The next turn began, so the turn end held before it no longer applies. */
  turnStarted(): void {
    this.boundaryHeld = false;
  }

  /** Whether the turn end just reached must wait for a steer. */
  holdBoundary(): boolean {
    this.boundaryHeld = this.pending;
    return this.boundaryHeld;
  }

  /**
   * Whether a held turn end can take effect now; it does so only once. Any
   * queued input prevents it, because that input is the next turn.
   */
  releaseBoundary(): boolean {
    if (!this.boundaryHeld || this.unanswered.size > 0 || this.queued.size > 0)
      return false;
    this.boundaryHeld = false;
    return true;
  }
}
