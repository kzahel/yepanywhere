/**
 * One owner for everything a runtime check opens, so that a failed assertion,
 * a hang or a failed close never leaves the rest behind.
 */
const CLOSE_LIMIT_MS = 15_000;

/** Settle as `promise` does, or reject once `limitMs` has passed. */
export async function within(limitMs, label, promise) {
  let timer;
  const overdue = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} did not finish within ${limitMs} ms`)),
      limitMs,
    );
  });
  try {
    return await Promise.race([promise, overdue]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Run `operation(own)` for at most `limitMs`. Whatever it registered with
 * `own(label, close)` is then closed, newest first, each on its own deadline.
 */
export async function runOwned(limitMs, operation) {
  const owned = [];
  const failures = [];
  const own = (label, close) => owned.push({ label, close });
  try {
    return await within(limitMs, "The check", operation(own));
  } catch (error) {
    failures.push(error);
  } finally {
    for (const { label, close } of owned.reverse())
      try {
        await within(CLOSE_LIMIT_MS, `Closing ${label}`, close());
      } catch (error) {
        failures.push(error);
      }
  }
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(
    failures,
    failures.map((error) => error.message).join("; "),
  );
}
