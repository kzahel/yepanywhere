import { randomUUID } from "node:crypto";
import type { PendingAsk } from "./project-boss-asks.js";

/** After a message was lost or refused, how long before YA sends another. */
const WAKE_RETRY_MS = 10 * 60_000;
/** Lets what happens together go in one message, also when told at once. */
const SETTLE_MS = 5_000;
const CACHE_LEAD_MS = 30_000;
const MINUTE_MS = 60_000;
/** At rest this long, a boss has no message of the user's still to read. */
const REST_MS = 1_000;
/** How often to look at a boss that works, or at a message not yet read. */
const RECHECK_MS = 60_000;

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
  /** It works, or has the user's own message to read first. */
  busy(bossId: string): boolean;
  /** Sends the message that carries the news; false when it was refused. */
  post(bossId: string, tempId: string, wanted: () => boolean): Promise<boolean>;
  /** Whether a sent message still waits in YA's queue. */
  queued(bossId: string, tempId: string): boolean;
  /** Takes back a sent message that still waits in YA's queue. */
  cancel(bossId: string, tempId: string): void;
}

/**
 * One message of YA's own at a time per boss: first the wait for it, then the
 * wait for the boss to be at rest, then the message until its provider reads
 * it. What it says is composed when it is read.
 */
export class BossWakes {
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** The message on its way, and from when to look whether it is lost. */
  private readonly posted = new Map<
    string,
    { tempId: string; lookAt?: number }
  >();
  private readonly notBefore = new Map<string, number>();
  private readonly shelves = new Map<string, { expiry: number; at: number }>();
  private closed = false;

  constructor(private readonly deps: BossWakesDeps) {}

  /** Preserve the settling deadline across schedule(), isDue() and admission. */
  cacheDeadline(bossId: string, expiry: number | undefined): number[] {
    const now = Date.now();
    if (expiry === undefined || !(expiry > now)) {
      this.shelves.delete(bossId);
      return [];
    }
    let shelf = this.shelves.get(bossId);
    if (shelf?.expiry !== expiry) {
      shelf = { expiry, at: Math.max(now + SETTLE_MS, expiry - CACHE_LEAD_MS) };
      this.shelves.set(bossId, shelf);
    }
    return shelf.at < expiry ? [shelf.at] : [];
  }

  /** After any change in what a boss is owed or how long it may wait. */
  schedule(bossId: string): void {
    this.stopTimer(bossId);
    if (this.closed) return;
    const due = this.deps.dueAt(bossId);
    if (!this.isDue(bossId)) this.takeBack(bossId);
    if (due === undefined) return;
    const posted = this.posted.get(bossId);
    if (posted) {
      this.watch(bossId);
      return;
    }
    const at = Math.max(due, this.notBefore.get(bossId) ?? 0);
    this.after(bossId, at - Date.now(), () => void this.wake(bossId));
  }

  /** Its turn ended; what the user has queued for it goes first. */
  rested(bossId: string): void {
    this.waitAtLeast(bossId, REST_MS);
    this.schedule(bossId);
  }

  /** A timer can fire a little before the clock says so. */
  private isDue(bossId: string): boolean {
    return (this.deps.dueAt(bossId) ?? Infinity) <= Date.now() + 100;
  }

  private async wake(bossId: string): Promise<void> {
    if (!this.isDue(bossId)) return this.schedule(bossId);
    // The end of its turn also asks again.
    if (this.deps.busy(bossId))
      return this.after(bossId, RECHECK_MS, () => this.schedule(bossId));
    const tempId = `project-boss-${randomUUID()}`;
    const posted: { tempId: string; lookAt?: number } = { tempId };
    this.posted.set(bossId, posted);
    const accepted = await this.deps.post(
      bossId,
      tempId,
      () => this.posted.get(bossId) === posted && this.isDue(bossId),
    );
    if (this.posted.get(bossId) !== posted) return;
    if (!accepted) {
      // A refresh or a cooling cache can withdraw admission. Recompute the
      // deadline without applying the failed-delivery penalty to urgent news.
      if (!this.isDue(bossId) || this.deps.busy(bossId)) {
        this.posted.delete(bossId);
        return this.schedule(bossId);
      }
      return this.lost(bossId);
    }
    posted.lookAt = Date.now() + RECHECK_MS;
    this.watch(bossId);
  }

  /** Nothing reports a message the user takes out of YA's queue. */
  private watch(bossId: string): void {
    const posted = this.posted.get(bossId);
    if (posted?.lookAt === undefined) return;
    this.after(bossId, posted.lookAt - Date.now(), () => {
      if (this.posted.get(bossId) !== posted) return;
      if (!this.deps.queued(bossId, posted.tempId)) return this.lost(bossId);
      posted.lookAt = Date.now() + RECHECK_MS;
      this.watch(bossId);
    });
  }

  /** A message on its way to the provider: is it the one sent from here? */
  carries(bossId: string, tempId: string | undefined): boolean {
    if (!tempId || this.posted.get(bossId)?.tempId !== tempId) return false;
    this.posted.delete(bossId);
    this.shelves.delete(bossId);
    this.stopTimer(bossId);
    return true;
  }

  /** The message will not be read; what it was for waits a while longer. */
  lost(bossId: string): void {
    this.posted.delete(bossId);
    this.waitAtLeast(bossId, WAKE_RETRY_MS);
    this.schedule(bossId);
  }

  private waitAtLeast(bossId: string, ms: number): void {
    const until = Math.max(this.notBefore.get(bossId) ?? 0, Date.now() + ms);
    this.notBefore.set(bossId, until);
  }

  /** The boss's process ended, and a message in its queue with it. */
  processEnded(bossId: string): void {
    if (this.posted.has(bossId)) this.lost(bossId);
    else this.schedule(bossId);
  }

  /** Stops the wait, or takes back the message while it is in YA's queue. */
  takeBack(bossId: string): void {
    this.stopTimer(bossId);
    const posted = this.posted.get(bossId);
    if (!posted) return;
    this.posted.delete(bossId);
    this.deps.cancel(bossId, posted.tempId);
  }

  stop(): void {
    for (const bossId of [...this.timers.keys(), ...this.posted.keys()])
      this.takeBack(bossId);
    this.notBefore.clear();
    this.shelves.clear();
  }

  /** For good, when the server stops. */
  close(): void {
    this.closed = true;
    this.stop();
  }

  private after(bossId: string, ms: number, run: () => void): void {
    this.stopTimer(bossId);
    const timer = setTimeout(
      () => {
        this.timers.delete(bossId);
        run();
      },
      Math.max(0, ms),
    );
    timer.unref();
    this.timers.set(bossId, timer);
  }

  private stopTimer(bossId: string): void {
    clearTimeout(this.timers.get(bossId));
    this.timers.delete(bossId);
  }
}
