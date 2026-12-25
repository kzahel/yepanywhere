import type { Message } from "../../types";
import { requestDeadlineSignal } from "../../api/requestDeadline";
import type { HydrateSessionMessagesResult } from "../sourceRuntimeTypes";
import { trimmedMessageIds } from "./trimmedBodyMerge";

/** The server's limit for one hydration request. */
const HYDRATION_BATCH_SIZE = 500;
/** How often one demand asks again after its window was replaced. */
export const OVERTAKEN_LIMIT = 3;

export type MessageHydrationStatus = "idle" | "loading" | "error";

/**
 * A batch ends as `"replaced"` when its window ended first, and as
 * `"withdrawn"` when nothing it held was wanted any more at its turn.
 */
type BatchOutcome = "complete" | "failed" | "replaced" | "withdrawn";

/** What one caller asked for, and whether it still wants it. */
interface Demand {
  messageIds: ReadonlySet<string>;
  wants(id: string): boolean;
}

export interface MessageHydrationOwner {
  /** The loaded window's life; a view that closed keeps an aborted one. */
  window(): AbortSignal;
  /** The full reload under way, if any. It should bring every body itself. */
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
  /** Hydration cannot complete this window: discard it and load it in full. */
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
 *
 * A window has one request under way at most. The server admits only a few per
 * user, and a reader can open many turns before the first one answers. A batch
 * that waits its turn is sent only for what is still wanted by then.
 */
export class MessageHydration {
  private readonly inFlight = new Map<string, Promise<BatchOutcome>>();
  private readonly failed = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private readonly demands = new Set<Demand>();
  /** Settles when the last batch in this window's queue has. */
  private queue: Promise<unknown> = Promise.resolve();
  private trimmedRowsSeen = false;

  constructor(private readonly owner: MessageHydrationOwner) {}

  /**
   * Whether this view ever held a trimmed row. While it has not, nothing needs
   * to look for any, however long the transcript is.
   */
  hasSeenTrimmedRows = (): boolean => this.trimmedRowsSeen;

  /** The loading layer put trimmed rows into the window. */
  noteTrimmedRows(): void {
    if (this.trimmedRowsSeen) return;
    this.trimmedRowsSeen = true;
    this.notify();
  }

  /**
   * Fetch the bodies of those named messages that are loaded without one.
   * Resolves true once none of them is still missing its body; a failure is
   * reported by `statusOf` and retried by calling this again. When the window
   * is replaced meanwhile, whatever the new one still lacks is requested anew.
   *
   * `wants` is asked again before each batch: what it gives up meanwhile is not
   * requested, unless another caller wants it, and does not count as failed.
   */
  async hydrate(
    messageIds: Iterable<string>,
    wants: (id: string) => boolean = () => true,
  ): Promise<boolean> {
    const demand: Demand = { messageIds: new Set(messageIds), wants };
    this.demands.add(demand);
    try {
      return await this.fulfil(demand);
    } finally {
      this.demands.delete(demand);
    }
  }

  private async fulfil(demand: Demand): Promise<boolean> {
    for (let attempt = 0; ; attempt += 1) {
      const lacking = this.stillTrimmed(demand.messageIds);
      if (lacking.length === 0) return true;
      const wanted = lacking.filter(demand.wants);
      const window = this.owner.window();
      if (wanted.length === 0 || window.aborted) return false;
      if (attempt > OVERTAKEN_LIMIT) {
        this.settle([], wanted);
        return false;
      }
      const reload = this.owner.pendingFullReload();
      if (reload !== undefined) {
        await reload;
        continue;
      }
      if (!this.owner.mayRequest()) {
        this.owner.reloadInFull();
        return false;
      }
      const outcomes = await Promise.all(this.requestAll(wanted, window));
      if (outcomes.includes("failed")) return false;
    }
  }

  /** The requests that cover these messages, joining those under way. */
  private requestAll(
    messageIds: readonly string[],
    window: AbortSignal,
  ): Promise<BatchOutcome>[] {
    const pending = new Set<Promise<BatchOutcome>>();
    const unrequested: string[] = [];
    for (const id of messageIds) {
      const shared = this.inFlight.get(id);
      if (shared !== undefined) pending.add(shared);
      else unrequested.push(id);
    }
    let previous: Promise<BatchOutcome> | undefined;
    for (let at = 0; at < unrequested.length; at += HYDRATION_BATCH_SIZE) {
      const batch = unrequested.slice(at, at + HYDRATION_BATCH_SIZE);
      previous = this.runBatch(batch, this.queue, previous, window);
      this.queue = previous;
      pending.add(previous);
      for (const id of batch) {
        this.failed.delete(id);
        this.inFlight.set(id, previous);
      }
    }
    if (unrequested.length > 0) this.notify();
    return [...pending];
  }

  /** Hydrate every trimmed message loaded now, including earlier failures. */
  hydrateLoaded(wants?: () => boolean): Promise<boolean> {
    return this.hydrate(trimmedMessageIds(this.owner.readMessages()), wants);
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

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  /** Forget progress on a window whose life has just ended. */
  reset(): void {
    this.queue = Promise.resolve();
    if (this.inFlight.size === 0 && this.failed.size === 0) return;
    this.inFlight.clear();
    this.failed.clear();
    this.notify();
  }

  private async runBatch(
    queued: readonly string[],
    turn: Promise<unknown>,
    previousOfDemand: Promise<BatchOutcome> | undefined,
    window: AbortSignal,
  ): Promise<BatchOutcome> {
    await turn.catch(() => {});
    const previous = await previousOfDemand;
    // The window can close during either wait.
    if (window.aborted) return "replaced";
    // The rest of a demand would fail the same way.
    if (previous === "failed") {
      this.settle(queued, queued);
      return "failed";
    }
    const batch = this.stillTrimmed(queued.filter((id) => this.isWanted(id)));
    const dropped = queued.filter((id) => !batch.includes(id));
    if (dropped.length > 0) this.settle(dropped, []);
    if (batch.length === 0) return "withdrawn";
    let result: HydrateSessionMessagesResult;
    try {
      result = await this.request(batch, window);
    } catch (error) {
      if (window.aborted) return "replaced";
      if (isRouteUnavailable(error) || !this.owner.mayRequest())
        this.owner.reloadInFull();
      else this.settle(batch, batch);
      return "failed";
    }
    if (window.aborted) return "replaced";
    this.owner.apply(result.messages);
    const missingIds = new Set(result.missingIds);
    const incomplete = this.stillTrimmed(batch);
    if (incomplete.some((id) => missingIds.has(id))) {
      this.owner.reloadInFull();
      return "failed";
    }
    this.settle(batch, incomplete);
    return incomplete.length === 0 ? "complete" : "failed";
  }

  /**
   * Ends with the window or the shared API deadline, which a caller's own
   * signal replaces, even where a transport cannot cancel what it has sent.
   */
  private async request(
    batch: readonly string[],
    window: AbortSignal,
  ): Promise<HydrateSessionMessagesResult> {
    const deadline = requestDeadlineSignal(undefined);
    const request = new AbortController();
    const abandon = () => request.abort(window.reason);
    const expire = () => request.abort(deadline?.reason);
    window.addEventListener("abort", abandon, { once: true });
    deadline?.addEventListener("abort", expire, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        request.signal.addEventListener("abort", () =>
          reject(request.signal.reason),
        );
        this.owner.request(batch, request.signal).then(resolve, reject);
      });
    } finally {
      window.removeEventListener("abort", abandon);
      deadline?.removeEventListener("abort", expire);
    }
  }

  private isWanted(id: string): boolean {
    for (const demand of this.demands) {
      if (demand.messageIds.has(id) && demand.wants(id)) return true;
    }
    return false;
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

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
