export interface SourceVersionedAcceptedValue<Value> {
  sourceVersion: string;
  value: Value;
}

export type SourceVersionedWorkResult<Value> =
  | {
      status: "computed" | "hit" | "joined";
      sourceVersion: string;
      value: Value;
      retained: boolean;
    }
  | {
      status: "stale";
      sourceVersion: string;
      previous?: Readonly<SourceVersionedAcceptedValue<Value>>;
    };

export interface SourceVersionedSingleFlightStats {
  cacheHits: number;
  acceptedPeeks: number;
  joinedCalls: number;
  /** Callers whose signal aborted before their result arrived. */
  detachedWaiters: number;
  workStarts: number;
  /** Computations aborted because their last waiter left. */
  stoppedWork: number;
  staleCompletions: number;
  unretainedCompletions: number;
  failures: number;
  evictions: number;
  trackedKeys: number;
  retainedEntries: number;
  retainedBytes: number;
  /** Includes stopped computations that have not settled yet. */
  inFlight: number;
}

/**
 * What an unfinished computation does once every caller has left. `continue`
 * suits work whose result is retained or is cheap to finish.
 */
export type LastWaiterPolicy = "continue" | "stop-on-last-waiter";

export interface SourceVersionedSingleFlightOptions<Value> {
  /** Infinity retains every key; use only for an independently bounded key set. */
  maxRetainedBytes: number;
  estimateBytes(value: Value): number;
  /**
   * Allow current-version work to satisfy and coalesce callers without keeping
   * the result after the in-flight request settles.
   */
  shouldRetain?(value: Value): boolean;
  /**
   * Return an unretained best-effort result even when its source fence moved
   * during work. The value is never admitted to the cache.
   */
  acceptUnretainedWhenStale?: boolean;
  /** Defaults to `continue`. */
  lastWaiterPolicy?: LastWaiterPolicy;
}

export interface SourceVersionedWorkOptions<Key, Value> {
  key: Key;
  /** Exact source identity observed immediately before this admission. */
  sourceVersion: string;
  /**
   * This caller's interest. Aborting it rejects only this caller's promise; a
   * caller without a signal stays interested until the work settles.
   */
  signal?: AbortSignal;
  /**
   * `ownerSignal` belongs to the computation, not to the caller that started
   * it. It aborts only under `stop-on-last-waiter`.
   */
  compute(
    previous: Readonly<SourceVersionedAcceptedValue<Value>> | undefined,
    ownerSignal: AbortSignal,
  ): Promise<Value>;
  isCurrent(sourceVersion: string): boolean | Promise<boolean>;
}

interface RetainedValue<Value> extends SourceVersionedAcceptedValue<Value> {
  bytes: number;
  lastAccess: number;
}

interface InFlight<Value> {
  sourceVersion: string;
  invalidationGeneration: number;
  promise: Promise<SourceVersionedWorkResult<Value>>;
  owner: AbortController;
  /** Callers that have not left. */
  waiters: number;
  computing: boolean;
}

interface WorkEntry<Value> {
  invalidationGeneration: number;
  retained?: RetainedValue<Value>;
  inFlights: Set<InFlight<Value>>;
}

/**
 * Retains one accepted projection per logical key and coalesces work only when
 * callers observed the same source version. A changed source starts a distinct
 * generation, while a late success or failure is classified as stale instead of
 * publishing over or failing newer evidence. Callers must freshly observe
 * `sourceVersion`; `isCurrent` closes the race between that observation and
 * asynchronous completion. A failure from the current generation still rejects.
 * Stopped work is never joined and never publishes, so a caller that arrives
 * while it winds down starts its own computation.
 */
export class SourceVersionedSingleFlight<Key, Value> {
  private readonly entries = new Map<Key, WorkEntry<Value>>();
  private readonly maxRetainedBytes: number;
  private readonly estimateBytes: (value: Value) => number;
  private readonly shouldRetain: (value: Value) => boolean;
  private readonly acceptUnretainedWhenStale: boolean;
  private readonly lastWaiterPolicy: LastWaiterPolicy;
  private accessSequence = 0;
  private retainedBytes = 0;
  private cacheHits = 0;
  private acceptedPeeks = 0;
  private joinedCalls = 0;
  private detachedWaiters = 0;
  private workStarts = 0;
  private stoppedWork = 0;
  private staleCompletions = 0;
  private unretainedCompletions = 0;
  private failures = 0;
  private evictions = 0;

  constructor(options: SourceVersionedSingleFlightOptions<Value>) {
    if (
      Number.isNaN(options.maxRetainedBytes) ||
      options.maxRetainedBytes < 0
    ) {
      throw new RangeError("maxRetainedBytes must be a non-negative number");
    }
    this.maxRetainedBytes = options.maxRetainedBytes;
    this.estimateBytes = options.estimateBytes;
    this.shouldRetain = options.shouldRetain ?? (() => true);
    this.acceptUnretainedWhenStale = options.acceptUnretainedWhenStale ?? false;
    this.lastWaiterPolicy = options.lastWaiterPolicy ?? "continue";
  }

  run(
    options: SourceVersionedWorkOptions<Key, Value>,
  ): Promise<SourceVersionedWorkResult<Value>> {
    if (options.signal?.aborted) return Promise.reject(options.signal.reason);
    const entry = this.getOrCreateEntry(options.key);
    const invalidationGeneration = entry.invalidationGeneration;

    if (entry.retained?.sourceVersion === options.sourceVersion) {
      this.cacheHits += 1;
      entry.retained.lastAccess = ++this.accessSequence;
      return Promise.resolve({
        status: "hit",
        sourceVersion: options.sourceVersion,
        value: entry.retained.value,
        retained: true,
      });
    }

    let existing: InFlight<Value> | undefined;
    for (const candidate of entry.inFlights) {
      if (
        candidate.sourceVersion === options.sourceVersion &&
        candidate.invalidationGeneration === invalidationGeneration &&
        !candidate.owner.signal.aborted
      ) {
        existing = candidate;
        break;
      }
    }
    if (existing) {
      this.joinedCalls += 1;
      return this.waitFor(existing, options.signal).then((result) =>
        result.status === "computed" ? { ...result, status: "joined" } : result,
      );
    }

    const previous = entry.retained
      ? {
          sourceVersion: entry.retained.sourceVersion,
          value: entry.retained.value,
        }
      : undefined;
    this.workStarts += 1;

    const isStale = async (): Promise<boolean> =>
      entry.invalidationGeneration !== invalidationGeneration ||
      !(await options.isCurrent(options.sourceVersion)) ||
      entry.invalidationGeneration !== invalidationGeneration;
    const staleResult = (): SourceVersionedWorkResult<Value> => ({
      status: "stale",
      sourceVersion: options.sourceVersion,
      ...(entry.retained
        ? {
            previous: {
              sourceVersion: entry.retained.sourceVersion,
              value: entry.retained.value,
            },
          }
        : {}),
    });

    const owner = new AbortController();
    let computeSucceeded = false;
    let inFlight!: InFlight<Value>;
    const promise = Promise.resolve()
      .then(() => {
        owner.signal.throwIfAborted();
        return options.compute(previous, owner.signal);
      })
      .then(async (value): Promise<SourceVersionedWorkResult<Value>> => {
        owner.signal.throwIfAborted();
        inFlight.computing = false;
        computeSucceeded = true;
        const shouldRetain = this.shouldRetain(value);
        if (await isStale()) {
          if (!shouldRetain && this.acceptUnretainedWhenStale) {
            this.unretainedCompletions += 1;
            return {
              status: "computed",
              sourceVersion: options.sourceVersion,
              value,
              retained: false,
            };
          }
          this.staleCompletions += 1;
          return staleResult();
        }

        if (entry.retained) this.releaseRetained(entry);
        if (!shouldRetain) {
          this.unretainedCompletions += 1;
          return {
            status: "computed",
            sourceVersion: options.sourceVersion,
            value,
            retained: false,
          };
        }

        const bytes = this.measureValue(value);
        const retained: RetainedValue<Value> = {
          sourceVersion: options.sourceVersion,
          value,
          bytes,
          lastAccess: ++this.accessSequence,
        };
        entry.retained = retained;
        this.retainedBytes += bytes;
        this.trimToBudget();

        return {
          status: "computed",
          sourceVersion: options.sourceVersion,
          value,
          retained: entry.retained === retained,
        };
      })
      .catch(async (error: unknown) => {
        inFlight.computing = false;
        // Nobody is waiting, so this is neither a failure nor worth a fence.
        if (owner.signal.aborted) throw error;
        this.failures += 1;
        // A failed read from an obsolete source says nothing about the current
        // source. Classify it exactly like a stale successful completion so a
        // follow-latest caller can join or reuse the current generation.
        if (!computeSucceeded && (await isStale())) {
          this.staleCompletions += 1;
          return staleResult();
        }
        throw error;
      })
      .finally(() => {
        entry.inFlights.delete(inFlight);
        if (!entry.retained && entry.inFlights.size === 0) {
          this.entries.delete(options.key);
        }
      });
    inFlight = {
      sourceVersion: options.sourceVersion,
      invalidationGeneration,
      promise,
      owner,
      waiters: 0,
      computing: true,
    };
    entry.inFlights.add(inFlight);
    return this.waitFor(inFlight, options.signal);
  }

  /**
   * Return the latest accepted value without asserting that its source is
   * still current. This is for non-blocking consumers that prefer boundedly
   * stale enrichment while a separate refresh runs in the background.
   */
  getAccepted(
    key: Key,
  ): Readonly<SourceVersionedAcceptedValue<Value>> | undefined {
    const retained = this.entries.get(key)?.retained;
    if (!retained) return undefined;
    this.acceptedPeeks += 1;
    retained.lastAccess = ++this.accessSequence;
    return { sourceVersion: retained.sourceVersion, value: retained.value };
  }

  invalidate(key: Key): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.invalidationGeneration += 1;
    this.releaseRetained(entry);
    if (entry.inFlights.size === 0) this.entries.delete(key);
  }

  clear(): void {
    for (const [key, entry] of this.entries) {
      entry.invalidationGeneration += 1;
      this.releaseRetained(entry);
      if (entry.inFlights.size === 0) this.entries.delete(key);
    }
  }

  getStats(): SourceVersionedSingleFlightStats {
    let retainedEntries = 0;
    let inFlight = 0;
    for (const entry of this.entries.values()) {
      if (entry.retained) retainedEntries += 1;
      inFlight += entry.inFlights.size;
    }
    return {
      cacheHits: this.cacheHits,
      acceptedPeeks: this.acceptedPeeks,
      joinedCalls: this.joinedCalls,
      detachedWaiters: this.detachedWaiters,
      workStarts: this.workStarts,
      stoppedWork: this.stoppedWork,
      staleCompletions: this.staleCompletions,
      unretainedCompletions: this.unretainedCompletions,
      failures: this.failures,
      evictions: this.evictions,
      trackedKeys: this.entries.size,
      retainedEntries,
      retainedBytes: this.retainedBytes,
      inFlight,
    };
  }

  private waitFor(
    inFlight: InFlight<Value>,
    signal: AbortSignal | undefined,
  ): Promise<SourceVersionedWorkResult<Value>> {
    inFlight.waiters += 1;
    if (!signal) return inFlight.promise;
    return new Promise((resolve, reject) => {
      const leave = () => {
        this.detachedWaiters += 1;
        inFlight.waiters -= 1;
        if (
          inFlight.waiters === 0 &&
          inFlight.computing &&
          this.lastWaiterPolicy === "stop-on-last-waiter"
        ) {
          this.stoppedWork += 1;
          inFlight.owner.abort(signal.reason);
        }
        reject(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      // These handlers outlive a departed waiter, so work that fails after
      // everyone left is not an unhandled rejection.
      inFlight.promise.then(
        (result) => {
          signal.removeEventListener("abort", leave);
          resolve(result);
        },
        (error: unknown) => {
          signal.removeEventListener("abort", leave);
          reject(error);
        },
      );
    });
  }

  private getOrCreateEntry(key: Key): WorkEntry<Value> {
    const existing = this.entries.get(key);
    if (existing) return existing;
    const entry: WorkEntry<Value> = {
      invalidationGeneration: 0,
      inFlights: new Set(),
    };
    this.entries.set(key, entry);
    return entry;
  }

  private measureValue(value: Value): number {
    const bytes = this.estimateBytes(value);
    if (!Number.isFinite(bytes) || bytes < 0) {
      throw new RangeError(
        "estimateBytes must return a finite non-negative number",
      );
    }
    return Math.ceil(bytes);
  }

  private trimToBudget(): void {
    while (this.retainedBytes > this.maxRetainedBytes) {
      let oldest: [Key, WorkEntry<Value>] | undefined;
      for (const [key, entry] of this.entries) {
        const retained = entry.retained;
        if (!retained) continue;
        const oldestRetained = oldest?.[1].retained;
        if (
          !oldestRetained ||
          retained.lastAccess < oldestRetained.lastAccess
        ) {
          oldest = [key, entry];
        }
      }
      if (!oldest) return;
      const [oldestKey, oldestEntry] = oldest;
      this.releaseRetained(oldestEntry);
      if (oldestEntry.inFlights.size === 0) {
        this.entries.delete(oldestKey);
      }
      this.evictions += 1;
    }
  }

  private releaseRetained(entry: WorkEntry<Value>): void {
    if (!entry.retained) return;
    this.retainedBytes -= entry.retained.bytes;
    entry.retained = undefined;
  }
}
