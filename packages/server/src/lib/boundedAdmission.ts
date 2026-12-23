/**
 * Runs at most `running` pieces of work at once and lets at most `waiting` more
 * wait their turn, in order. `perOwner` keeps one owner from taking every place.
 * Slots pass directly from one owner to the next, so
 * nothing here polls or owns a timer.
 */
export class BoundedAdmission {
  private active = 0;
  private readonly queue = new Set<() => void>();
  /** Places each owner holds, running or waiting. */
  private readonly held = new Map<string, number>();

  constructor(
    private readonly limits: {
      running: number;
      waiting: number;
      perOwner: number;
    },
  ) {}

  /**
   * Take a slot; the returned function gives it back. `full` means there was no
   * room even to wait, `aborted` that the caller left before its turn came. A
   * caller can also leave just as its turn comes, so check the signal again.
   */
  async acquire(
    owner: string,
    signal?: AbortSignal,
  ): Promise<(() => void) | "full" | "aborted"> {
    if (signal?.aborted) return "aborted";
    const running = this.active < this.limits.running;
    const held = this.held.get(owner) ?? 0;
    if (
      held >= this.limits.perOwner ||
      (!running && this.queue.size >= this.limits.waiting)
    )
      return "full";
    this.held.set(owner, held + 1);
    if (running) this.active += 1;
    else if (!(await this.waitForSlot(signal))) {
      this.leave(owner);
      return "aborted";
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.leave(owner);
      this.release();
    };
  }

  private waitForSlot(signal: AbortSignal | undefined): Promise<boolean> {
    return new Promise((resolve) => {
      const take = () => {
        signal?.removeEventListener("abort", leave);
        resolve(true);
      };
      const leave = () => {
        this.queue.delete(take);
        resolve(false);
      };
      this.queue.add(take);
      signal?.addEventListener("abort", leave, { once: true });
    });
  }

  private leave(owner: string): void {
    const held = (this.held.get(owner) ?? 1) - 1;
    if (held > 0) this.held.set(owner, held);
    else this.held.delete(owner);
  }

  private release(): void {
    const next = this.queue.values().next().value;
    if (!next) {
      this.active -= 1;
      return;
    }
    this.queue.delete(next);
    next();
  }
}
