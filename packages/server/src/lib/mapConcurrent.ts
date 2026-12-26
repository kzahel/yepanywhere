/**
 * Each item's result in item order, with at most `limit` visits running at
 * once. The first failure or an abort admits no further visit, and rejects
 * only once the visits already running have ended.
 */
export async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  visit: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<R[]> {
  signal?.throwIfAborted();
  const results = new Array<R>(items.length);
  let next = 0;
  let stopped = false;
  const worker = async () => {
    try {
      while (!stopped && next < items.length) {
        signal?.throwIfAborted();
        const index = next++;
        results[index] = await visit(items[index] as T);
      }
    } catch (error) {
      stopped = true;
      throw error;
    }
  };
  const settled = await Promise.allSettled(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  for (const result of settled)
    if (result.status === "rejected") throw result.reason;
  signal?.throwIfAborted();
  return results;
}
