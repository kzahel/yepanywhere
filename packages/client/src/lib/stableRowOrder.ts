/**
 * `next` with every row that `shownKeys` lists kept in that order and the
 * others after them, in `next`'s order. Keys that `next` lacks are dropped.
 * It keeps list rows from trading places while they are updated live.
 */
export function withStableRowOrder<T>(
  next: readonly T[],
  shownKeys: readonly string[],
  keyOf: (row: T) => string,
): T[] {
  const byKey = new Map(next.map((row) => [keyOf(row), row]));
  const kept: T[] = [];
  for (const key of shownKeys) {
    const row = byKey.get(key);
    if (row) kept.push(row);
  }
  const shown = new Set(shownKeys);
  return [...kept, ...next.filter((row) => !shown.has(keyOf(row)))];
}
