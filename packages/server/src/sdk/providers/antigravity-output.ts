import type { SDKMessage } from "../types.js";

/**
 * How long a reply may stay open while detached work runs before it is
 * settled. From 1.5.15 `agy` holds the prompt open through its wakes and
 * sends nothing between a reply and the next wake, which can be minutes
 * away. Settling commits the row without closing it, so a slower model
 * pausing mid-reply resumes and updates the same live row in place instead
 * of splitting markdown across multiple rows.
 */
const HELD_REPLY_QUIET_MS = 2_000;

/**
 * Messages waiting for one session's consumer, and the signal that wakes the
 * session when a message, an input or any state it waits on changes.
 */
export class AntigravityOutput {
  readonly queued: SDKMessage[] = [];
  private wake: (() => void) | undefined;

  readonly changed = (): void => {
    this.wake?.();
    this.wake = undefined;
  };

  private waitForChange(): Promise<void> {
    return new Promise<void>((resolve) => {
      this.wake = resolve;
    });
  }

  /** Queues a message; a newer copy of the last one replaces it. */
  push(message: SDKMessage): void {
    if (this.queued.at(-1)?.uuid === message.uuid)
      this.queued[this.queued.length - 1] = message;
    else this.queued.push(message);
    this.changed();
  }

  /** Yields what is queued now, without waiting. */
  *drain(): Generator<SDKMessage, void, undefined> {
    while (this.queued.length) yield this.queued.shift()!;
  }

  /**
   * Yields messages as they come until `stopped`, or until none is queued and
   * `ready`. `stopped` wins over queued messages, which stay queued.
   */
  async *until(
    stopped: () => boolean,
    ready: () => boolean = () => false,
  ): AsyncGenerator<SDKMessage, void, undefined> {
    while (!stopped()) {
      if (this.queued.length) yield this.queued.shift()!;
      else if (ready()) return;
      else await this.waitForChange();
    }
  }

  /**
   * Yields a turn's messages until its prompts return, calling `onQuiet` when
   * a reply that `holdsReply` has been silent for a while.
   */
  async *turn(
    pending: () => boolean,
    holdsReply: () => boolean,
    onQuiet: () => void,
  ): AsyncGenerator<SDKMessage, void, undefined> {
    while (pending() || this.queued.length) {
      if (this.queued.length) {
        yield this.queued.shift()!;
        continue;
      }
      let quiet = false;
      const quietTimer = holdsReply()
        ? setTimeout(() => {
            quiet = true;
            this.changed();
          }, HELD_REPLY_QUIET_MS)
        : undefined;
      await this.waitForChange();
      clearTimeout(quietTimer);
      if (quiet && !this.queued.length) onQuiet();
    }
  }
}
