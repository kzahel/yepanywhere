/**
 * Runs at most `running` pieces of work at once and lets at most `waiting` more
 * wait their turn, in order. Slots pass directly from one owner to the next, so
 * nothing here polls or owns a timer.
 */
export class BoundedAdmission {
  private active = 0;
  private readonly queue = new Set<() => void>();

  constructor(private readonly limits: { running: number; waiting: number }) {}

  /**
   * Take a slot; the returned function gives it back. `full` means there was no
   * room even to wait, `aborted` that the caller left before its turn came.
   */
  async acquire(
    signal?: AbortSignal,
  ): Promise<(() => void) | "full" | "aborted"> {
    if (signal?.aborted) return "aborted";
    if (this.active < this.limits.running) this.active += 1;
    else if (this.queue.size >= this.limits.waiting) return "full";
    else if (!(await this.waitForSlot(signal))) return "aborted";
    let released = false;
    return () => {
      if (released) return;
      released = true;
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
