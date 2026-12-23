import type { Message } from "../../types";
import { requestDeadlineSignal } from "../../api/requestDeadline";
import type { HydrateSessionMessagesResult } from "../sourceRuntime";
import { trimmedMessageIds } from "./trimmedBodyMerge";

/** The server's limit for one hydration request. */
export const HYDRATION_BATCH_SIZE = 500;

export type MessageHydrationStatus = "idle" | "loading" | "error";

export interface MessageHydrationOwner {
  /** False once the view is gone, when no request may start. */
  isOpen(): boolean;
  /** The full reload under way, if any; it will bring every body itself. */
  pendingFullReload(): Promise<void> | undefined;
  readMessages(): readonly Message[];
  /** False when this server is known not to offer the route. */
  mayRequest(): boolean;
  request(
    messageIds: readonly string[],
    signal: AbortSignal,
  ): Promise<HydrateSessionMessagesResult>;
  /** Fill the loaded rows from complete copies, in one store update. */
  apply(messages: Message[]): void;
  /** Hydration cannot complete this window; load it again in full. */
  reloadInFull(): void;
}

/** A route this server does not have, rather than a request it failed. */
function isRouteUnavailable(error: unknown): boolean {
  const status = (error as { status?: unknown } | null)?.status;
  return status === 404 || status === 405 || status === 501;
}

/**
 * Fetches the bodies of loaded trimmed messages for one mounted session view.
 *
 * Progress is kept per message rather than per request, so two groups that
 * share messages share the request and each still reads its own status.
 */
export class MessageHydration {
  private readonly inFlight = new Map<string, Promise<boolean>>();
  private readonly failed = new Set<string>();
  private readonly listeners = new Set<() => void>();
  /** Aborted when the loaded window is discarded; replies to it are stale. */
  private generation = new AbortController();

  constructor(private readonly owner: MessageHydrationOwner) {}

  /**
   * Fetch the bodies of those named messages that are loaded without one.
   * Resolves true once none of them is still missing its body; a failure is
   * reported by `statusOf` and retried by calling this again.
   */
  async hydrate(messageIds: Iterable<string>): Promise<boolean> {
    const wanted = this.stillTrimmed(messageIds);
    if (wanted.length === 0) return true;
    if (!this.owner.isOpen()) return false;
    const reload = this.owner.pendingFullReload();
    if (reload) {
      await reload;
      return this.stillTrimmed(wanted).length === 0;
    }
    if (!this.owner.mayRequest()) {
      this.giveUp();
      return false;
    }
    const pending = new Set<Promise<boolean>>();
    const unrequested: string[] = [];
    for (const id of wanted) {
      const shared = this.inFlight.get(id);
      if (shared) pending.add(shared);
      else unrequested.push(id);
    }
    if (unrequested.length > 0) {
      const { signal } = this.generation;
      let previous = Promise.resolve(true);
      for (let at = 0; at < unrequested.length; at += HYDRATION_BATCH_SIZE) {
        const batch = unrequested.slice(at, at + HYDRATION_BATCH_SIZE);
        previous = this.runBatch(batch, previous, signal);
        pending.add(previous);
        for (const id of batch) {
          this.failed.delete(id);
          this.inFlight.set(id, previous);
        }
      }
      this.notify();
    }
    const settled = await Promise.all(pending);
    return settled.every(Boolean);
  }

  /** Hydrate every trimmed message loaded now, including earlier failures. */
  hydrateLoaded(): Promise<boolean> {
    return this.hydrate(trimmedMessageIds(this.owner.readMessages()));
  }

  /** Status of one group, given the IDs of its still-trimmed messages. */
  statusOf(messageIds: Iterable<string>): MessageHydrationStatus {
    let status: MessageHydrationStatus = "idle";
    for (const id of messageIds) {
      if (this.inFlight.has(id)) return "loading";
      if (this.failed.has(id)) status = "error";
    }
    return status;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Abandon work for a window that is being discarded. */
  reset(): void {
    this.generation.abort();
    this.generation = new AbortController();
    if (this.inFlight.size === 0 && this.failed.size === 0) return;
    this.inFlight.clear();
    this.failed.clear();
    this.notify();
  }

  private async runBatch(
    batch: readonly string[],
    previous: Promise<boolean>,
    generation: AbortSignal,
  ): Promise<boolean> {
    // One batch at a time: a whole window can be thousands of bodies, and the
    // rest of it would fail the same way.
    const proceed = await previous;
    if (generation.aborted) return false;
    if (!proceed) {
      this.settle(batch, batch);
      return false;
    }
    let result: HydrateSessionMessagesResult;
    try {
      result = await this.request(batch, generation);
    } catch (error) {
      if (generation.aborted) return false;
      if (isRouteUnavailable(error)) this.giveUp();
      else this.settle(batch, batch);
      return false;
    }
    if (generation.aborted) return false;
    this.owner.apply(result.messages);
    const missingIds = new Set(result.missingIds);
    const incomplete = this.stillTrimmed(batch);
    if (incomplete.some((id) => missingIds.has(id))) {
      this.giveUp();
      return false;
    }
    this.settle(batch, incomplete);
    return incomplete.length === 0;
  }

  /** A caller's own signal replaces the shared API deadline, so carry both. */
  private async request(
    batch: readonly string[],
    generation: AbortSignal,
  ): Promise<HydrateSessionMessagesResult> {
    const deadline = requestDeadlineSignal(undefined);
    const request = new AbortController();
    const abandon = () => request.abort(generation.reason);
    const expire = () => request.abort(deadline?.reason);
    generation.addEventListener("abort", abandon, { once: true });
    deadline?.addEventListener("abort", expire, { once: true });
    try {
      return await this.owner.request(batch, request.signal);
    } finally {
      generation.removeEventListener("abort", abandon);
      deadline?.removeEventListener("abort", expire);
    }
  }

  private stillTrimmed(messageIds: Iterable<string>): string[] {
    const ids = new Set(messageIds);
    return trimmedMessageIds(this.owner.readMessages()).filter((id) =>
      ids.has(id),
    );
  }

  private settle(batch: readonly string[], failed: readonly string[]): void {
    for (const id of batch) this.inFlight.delete(id);
    for (const id of failed) this.failed.add(id);
    this.notify();
  }

  private giveUp(): void {
    this.reset();
    this.owner.reloadInFull();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
