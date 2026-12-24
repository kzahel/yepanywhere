import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

/**
 * Where one retained list read spent its time.
 *
 * The query owner runs its reads one at a time and its index does the timed
 * work, so the index marks its own steps here instead of each query reporting
 * them. A mark outside `measureRetainedQuery` does nothing. The store holds
 * only numbers: a timer or socket created during a read may keep it alive.
 */
export interface RetainedQueryPhases {
  /** Bringing the index up to the published catalog. */
  syncMs: number;
  /** Choosing rows, from the first selection to the end of the last. */
  selectMs: number;
  /** Everything after that: row hydration, stats and response assembly. */
  hydrateMs: number;
}

interface Marks {
  syncAt?: number;
  selectAt?: number;
  selectedAt?: number;
}

const marks = new AsyncLocalStorage<Marks>();
/** Callers that joined one read share its result, and so its phases. */
const phasesByResult = new WeakMap<object, RetainedQueryPhases>();

/** The index began to synchronize; later calls in one read are ignored. */
export function markSynchronizeStart(): void {
  const current = marks.getStore();
  if (current) current.syncAt ??= performance.now();
}

export function measureSelect<T>(select: () => T): T {
  const current = marks.getStore();
  if (!current) return select();
  current.selectAt ??= performance.now();
  try {
    return select();
  } finally {
    current.selectedAt = performance.now();
  }
}

export async function measureRetainedQuery<T extends object>(
  read: () => Promise<T>,
): Promise<{ result: T; phases?: RetainedQueryPhases }> {
  const current: Marks = {};
  const result = await marks.run(current, read);
  const { syncAt, selectAt, selectedAt } = current;
  if (
    syncAt !== undefined &&
    selectAt !== undefined &&
    selectedAt !== undefined
  )
    phasesByResult.set(result, {
      syncMs: selectAt - syncAt,
      selectMs: selectedAt - selectAt,
      hydrateMs: performance.now() - selectedAt,
    });
  return { result, phases: phasesByResult.get(result) };
}
