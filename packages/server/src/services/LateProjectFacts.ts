import { getLogger } from "../logging/logger.js";

/**
 * Per-project facts a foreground read shows without waiting for them. A read
 * gives its load a short grace period, then answers with the facts last known
 * and lets the load finish; `onLate` names the projects whose facts turned out
 * different from what the last reader was given.
 *
 * At most one load runs. A read that arrives during one may have asked after
 * the load took its answer, so one more load follows it.
 */
export class LateProjectFacts<V> {
  private known = new Map<string, V>();
  /** Serialized facts last returned, to tell what a late load changed. */
  private served = new Map<string, string>();
  private loading: Promise<void> | null = null;
  private next: (() => Promise<Map<string, V>>) | null = null;
  /** Whether a reader left without the facts of the load now running. */
  private missed = false;

  constructor(private readonly onLate: (projectIds: string[]) => void) {}

  async read(
    load: () => Promise<Map<string, V>>,
    graceMs: number,
  ): Promise<Map<string, V>> {
    if (this.loading !== null) this.next = load;
    else this.start(load);
    let timer: NodeJS.Timeout | undefined;
    const settled = await Promise.race([
      this.loading!.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), graceMs);
      }),
    ]);
    clearTimeout(timer);
    if (!settled) this.missed = true;
    this.served = serialize(this.known);
    return new Map(this.known);
  }

  private start(load: () => Promise<Map<string, V>>): void {
    this.loading = load()
      .then((facts) => {
        this.known = new Map(facts);
      })
      .catch((error: unknown) => {
        getLogger().warn({ err: error }, "Project facts could not be read");
      })
      .then(() => {
        this.loading = null;
        const changed = this.missed ? this.changedSinceServed() : [];
        this.missed = false;
        if (this.next) {
          const next = this.next;
          this.next = null;
          this.start(next);
          // Its reader is answered by the load that just ended.
          this.missed = true;
        }
        if (changed.length > 0) this.onLate(changed);
      });
  }

  private changedSinceServed(): string[] {
    const current = serialize(this.known);
    return [...new Set([...this.served.keys(), ...current.keys()])].filter(
      (id) => this.served.get(id) !== current.get(id),
    );
  }
}

function serialize<V>(facts: ReadonlyMap<string, V>): Map<string, string> {
  return new Map([...facts].map(([id, value]) => [id, JSON.stringify(value)]));
}
