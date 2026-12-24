import { registerIdleSweep } from "../lib/processIdleSweep.js";
import type { SDKMessage } from "../sdk/types.js";
import { isProviderToolResult } from "./non-human-user-turn.js";
import { PROCESS_REPLAY_BUCKET_MS } from "./replay-window.js";

/** A growing snapshot: each state replaces the one before it. */
function isReplaceable(message: SDKMessage): boolean {
  return (
    isProviderToolResult(message) || message._passiveProviderUpdate === true
  );
}

/**
 * One process's recent messages for late-joining clients, covering the gap
 * before a row is in the provider's transcript.
 *
 * Buckets rotate on a fixed grid from construction, `PROCESS_REPLAY_BUCKET_MS`
 * apart, so a message stays readable for one to two bucket lengths. No timer
 * rotates them: every read and append first catches up with the grid, and the
 * process-wide idle sweep releases what nobody touches again. The sweep holds
 * this buffer only while it has messages.
 */
export class ReplayBuffer {
  private current: SDKMessage[] = [];
  private previous: SDKMessage[] = [];
  /** Monotonic, so a wall-clock change neither expires nor keeps messages. */
  private bucketStartedAt = performance.now();
  private stopped = false;
  private unregisterIdleSweep: (() => void) | null = null;

  /**
   * Replay position of each buffered message. Tool-result state updates get a
   * fresh position; other messages keep their original position on rebuffer.
   * A resubscribing client can skip what it already received.
   * Every buffered message is emitted synchronously after being buffered, so
   * a subscriber that has received a live message has received every message
   * buffered at or before `cursor` at that moment.
   */
  private readonly positions = new WeakMap<SDKMessage, number>();
  private lastPosition = 0;

  /** Position of the most recently buffered message (0 before any). */
  get cursor(): number {
    return this.lastPosition;
  }

  /** Position of a buffered message. */
  positionOf(message: SDKMessage): number | undefined {
    return this.positions.get(message);
  }

  /** Retained messages, oldest first. */
  messages(): SDKMessage[] {
    this.rotate();
    return [...this.previous, ...this.current];
  }

  append(message: SDKMessage): void {
    this.rotate();
    const replace = Boolean(message.uuid) && isReplaceable(message);
    if (replace) {
      for (const bucket of [this.previous, this.current]) {
        const index = bucket.findIndex(
          (old) => old.uuid === message.uuid && isReplaceable(old),
        );
        if (index !== -1) bucket.splice(index, 1);
      }
    }
    if (replace || !this.positions.has(message)) {
      this.lastPosition += 1;
      this.positions.set(message, this.lastPosition);
    }
    this.current.push(message);
    if (!this.stopped) {
      this.unregisterIdleSweep ??= registerIdleSweep(() => this.rotate());
    }
  }

  remove(messages: readonly SDKMessage[]): void {
    const kept = (message: SDKMessage) => !messages.includes(message);
    this.current = this.current.filter(kept);
    this.previous = this.previous.filter(kept);
  }

  /** Keep what is readable now for as long as the process object lives. */
  stop(): void {
    this.rotate();
    this.stopped = true;
    this.releaseIdleSweep();
  }

  private rotate(): void {
    if (this.stopped) return;
    const elapsed = Math.floor(
      (performance.now() - this.bucketStartedAt) / PROCESS_REPLAY_BUCKET_MS,
    );
    if (elapsed >= 1) {
      this.previous = elapsed === 1 ? this.current : [];
      this.current = [];
      this.bucketStartedAt += elapsed * PROCESS_REPLAY_BUCKET_MS;
    }
    if (this.current.length === 0 && this.previous.length === 0) {
      this.releaseIdleSweep();
    }
  }

  private releaseIdleSweep(): void {
    this.unregisterIdleSweep?.();
    this.unregisterIdleSweep = null;
  }
}
