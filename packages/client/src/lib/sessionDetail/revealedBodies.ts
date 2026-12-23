import type { MessageHydration } from "./messageHydration";

export type AbsentBodyStatus = "loading" | "error";
/** What to tell assistive technology about the bodies on screen. */
export type RevealPhase = "idle" | "loading" | "loaded" | "error";

type Hydration = Pick<MessageHydration, "hydrate" | "statusOf">;

/**
 * Requests the body of every trimmed message the revealed turns hold.
 *
 * Expanding a turn, loading older rows into an expanded turn, a reload and
 * turning Conversation View off all end the same way: rows without bodies are
 * on screen. Following what is displayed covers each of them, and shares any
 * request the loading layer already made.
 *
 * A body on its way reads as loading until its row renders with it. Failures
 * belong to the current display: hiding a row forgets its failure, so showing
 * it again asks again, while a row left on screen waits for `retry`.
 */
export class RevealedBodies {
  /** Each awaited body with the request that awaits it. */
  private readonly pending = new Map<string, object>();
  private readonly failed = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private arrived = false;

  constructor(private readonly hydration: Hydration) {}

  /** The trimmed messages now revealed; anything else is forgotten. */
  reveal(messageIds: ReadonlySet<string>): void {
    const gone = [...this.pending.keys()].filter((id) => !messageIds.has(id));
    const forgotten = [...this.failed].filter((id) => !messageIds.has(id));
    // Rows can render with their bodies before the request reports back. A row
    // that was hidden instead still has its request running.
    if (gone.length > 0 && this.hydration.statusOf(gone) === "idle")
      this.arrived = true;
    for (const id of gone) this.pending.delete(id);
    for (const id of forgotten) this.failed.delete(id);
    const wanted = [...messageIds].filter(
      (id) => !this.pending.has(id) && !this.failed.has(id),
    );
    if (wanted.length > 0) this.request(wanted);
    else if (gone.length + forgotten.length > 0) this.notify();
  }

  retry = (): void => {
    if (this.failed.size > 0) this.request([...this.failed]);
  };

  /** Status of rows that render without their body, by trimmed message ID. */
  statusOf(messageIds: readonly string[]): AbsentBodyStatus {
    return messageIds.every((id) => this.failed.has(id)) ? "error" : "loading";
  }

  phase = (): RevealPhase => {
    if (this.pending.size > 0) return "loading";
    if (this.failed.size > 0) return "error";
    return this.arrived ? "loaded" : "idle";
  };

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  private request(messageIds: readonly string[]): void {
    const request = {};
    for (const id of messageIds) {
      this.failed.delete(id);
      this.pending.set(id, request);
    }
    this.arrived = false;
    this.notify();
    void this.load(messageIds, (id) => this.pending.get(id) === request);
  }

  /**
   * `awaits` turns false for a body that was hidden since, even if it is shown
   * again: that asked anew, and only the newer request may report on it.
   */
  private async load(
    messageIds: readonly string[],
    awaits: (id: string) => boolean,
  ): Promise<void> {
    // The view opens its loading layer after its rows have mounted.
    await Promise.resolve();
    let complete = await this.hydration.hydrate(messageIds, awaits);
    if (!complete) {
      // Not a failure when the window has to be reloaded in full instead. The
      // second call waits for that reload.
      const failed = messageIds.filter(
        (id) => awaits(id) && this.hasFailed(id),
      );
      this.settle(failed, false);
      const rest = messageIds.filter(awaits);
      complete = await this.hydration.hydrate(rest, awaits);
    }
    this.settle(messageIds.filter(awaits), complete);
  }

  private hasFailed(id: string): boolean {
    return this.hydration.statusOf([id]) === "error";
  }

  private settle(messageIds: readonly string[], complete: boolean): void {
    if (messageIds.length === 0) return;
    for (const id of messageIds) {
      this.pending.delete(id);
      if (!complete) this.failed.add(id);
    }
    if (complete) this.arrived = true;
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
