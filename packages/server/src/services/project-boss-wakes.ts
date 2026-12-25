import { randomUUID } from "node:crypto";
import type { PendingAsk } from "./project-boss-asks.js";

/** After a message was lost or refused, how long before YA sends another. */
export const WAKE_RETRY_MS = 10 * 60_000;
/** Lets what happens together go in one message, also when told at once. */
const SETTLE_MS = 5_000;
const MINUTE_MS = 60_000;

/** When one item is due, from its start and the user's wait; null is never. */
export function dueAfter(since: number, minutes: number | null): number[] {
  return minutes === null
    ? []
    : [since + Math.max(minutes * MINUTE_MS, SETTLE_MS)];
}

/** The due times of the asks a boss has not been told of. */
export const asksDue = (asks: readonly PendingAsk[], minutes: number | null) =>
  asks.flatMap(({ since }) => dueAfter(since, minutes));

interface BossWakesDeps {
  /** When this boss should hear from YA unasked, or undefined for not. */
  dueAt(bossId: string): number | undefined;
  /** Sends the message that carries the news; false when it was refused. */
  post(bossId: string, tempId: string, wanted: () => boolean): Promise<boolean>;
  /** Takes back a sent message that still waits in YA's queue. */
  cancel(bossId: string, tempId: string): void;
}

/**
 * One message of YA's own at a time per boss: first the wait for it, then the
 * message until its provider reads it. What it says is composed when it is
 * read, so it never has to be replaced to carry more.
 */
export class BossWakes {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly posted = new Map<string, string>();
  private readonly notBefore = new Map<string, number>();

  constructor(private readonly deps: BossWakesDeps) {}

  /** After any change in what a boss is owed or how long it may wait. */
  schedule(bossId: string): void {
    this.stopTimer(bossId);
    const due = this.deps.dueAt(bossId);
    if (due === undefined) return this.takeBack(bossId);
    if (this.posted.has(bossId)) return;
    const at = Math.max(due, this.notBefore.get(bossId) ?? 0);
    const timer = setTimeout(
      () => {
        this.timers.delete(bossId);
        void this.wake(bossId);
      },
      Math.max(0, at - Date.now()),
    );
    timer.unref();
    this.timers.set(bossId, timer);
  }

  private async wake(bossId: string): Promise<void> {
    const tempId = `project-boss-${randomUUID()}`;
    this.posted.set(bossId, tempId);
    const accepted = await this.deps.post(
      bossId,
      tempId,
      () =>
        this.posted.get(bossId) === tempId &&
        this.deps.dueAt(bossId) !== undefined,
    );
    if (!accepted && this.posted.get(bossId) === tempId) this.lost(bossId);
  }

  /** A message on its way to the provider: is it the one sent from here? */
  carries(bossId: string, tempId: string | undefined): boolean {
    if (!tempId || this.posted.get(bossId) !== tempId) return false;
    this.posted.delete(bossId);
    return true;
  }

  /** The message will not be read; what it was for waits a while longer. */
  lost(bossId: string): void {
    this.posted.delete(bossId);
    this.notBefore.set(bossId, Date.now() + WAKE_RETRY_MS);
    this.schedule(bossId);
  }

  /** Stops the wait, or takes back the message while it is in YA's queue. */
  takeBack(bossId: string): void {
    this.stopTimer(bossId);
    const tempId = this.posted.get(bossId);
    if (!tempId) return;
    this.posted.delete(bossId);
    this.deps.cancel(bossId, tempId);
  }

  stop(): void {
    for (const bossId of [...this.timers.keys(), ...this.posted.keys()])
      this.takeBack(bossId);
    this.notBefore.clear();
  }

  private stopTimer(bossId: string): void {
    clearTimeout(this.timers.get(bossId));
    this.timers.delete(bossId);
  }
}
