import type { MessageHydration } from "./messageHydration";

export type AbsentBodyStatus = "loading" | "error";
/** What to tell assistive technology about the bodies on screen. */
export type RevealPhase = "idle" | "loading" | "loaded" | "error";

type Hydration = Pick<MessageHydration, "hydrate" | "statusOf">;

/**
 * Requests the body of every trimmed message the transcript displays.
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
  private displayed: ReadonlySet<string> = new Set();
  private readonly pending = new Set<string>();
  private readonly failed = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private arrived = false;

  constructor(private readonly hydration: Hydration) {}

  /** The trimmed messages now on screen; anything else is forgotten. */
  reveal(messageIds: ReadonlySet<string>): void {
    this.displayed = messageIds;
    const gone = [...this.pending].filter((id) => !messageIds.has(id));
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
    for (const id of messageIds) {
      this.failed.delete(id);
      this.pending.add(id);
    }
    this.arrived = false;
    this.notify();
    void this.load(messageIds);
  }

  private async load(messageIds: readonly string[]): Promise<void> {
    // The view opens its loading layer after its rows have mounted.
    await Promise.resolve();
    let wanted = messageIds;
    let complete = await this.hydration.hydrate(wanted);
    if (!complete) {
      // Not a failure when the window was replaced, or is being reloaded in
      // full, while the request ran. The second call waits for that reload.
      const failed = wanted.filter((id) => this.hasFailed(id));
      this.settle(failed, failed);
      wanted = wanted.filter((id) => !this.hasFailed(id));
      complete = await this.hydration.hydrate(wanted);
    }
    this.settle(wanted, complete ? [] : wanted);
  }

  private hasFailed(id: string): boolean {
    return this.hydration.statusOf([id]) === "error";
  }

  private settle(
    messageIds: readonly string[],
    failed: readonly string[],
  ): void {
    if (messageIds.length === 0) return;
    for (const id of messageIds) this.pending.delete(id);
    for (const id of failed) {
      if (this.displayed.has(id)) this.failed.add(id);
    }
    this.arrived =
      this.arrived ||
      (failed.length === 0 && messageIds.some((id) => this.displayed.has(id)));
    this.notify();
  }

  private notify(): void {
    for (const listener of [...this.listeners]) listener();
  }
}
