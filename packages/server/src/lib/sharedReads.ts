/**
 * Shares one read among callers that ask for the same key at the same time.
 *
 * A read that has started may already have loaded its source, so only callers
 * that arrive before it starts share it. Later ones share the next read, which
 * starts when this one settles: nobody is answered from before a change they
 * were told about. A herd that keeps arriving during a read therefore costs
 * that read and one more, and nothing is kept once a read settles.
 */
export class SharedReads<T> {
  private readonly waiting = new Map<string, Promise<T>>();
  private readonly running = new Map<string, Promise<T>>();

  /** Keys being read. Each has one read at a time, however many are waiting. */
  get size(): number {
    return new Set([...this.waiting.keys(), ...this.running.keys()]).size;
  }

  has(key: string): boolean {
    return this.waiting.has(key) || this.running.has(key);
  }

  run(key: string, read: () => Promise<T>): Promise<T> {
    const joined = this.waiting.get(key);
    if (joined !== undefined) return joined;
    // An idle key waits out the current event-loop turn, so callers that
    // arrived together share the first read.
    const ready =
      this.running.get(key)?.then(
        () => undefined,
        () => undefined,
      ) ?? new Promise<void>((resolve) => setImmediate(resolve));
    const shared: Promise<T> = ready
      .then(() => {
        this.waiting.delete(key);
        this.running.set(key, shared);
        return read();
      })
      .finally(() => {
        if (this.running.get(key) === shared) this.running.delete(key);
      });
    this.waiting.set(key, shared);
    return shared;
  }
}
