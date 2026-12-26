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
 * A check that passed still fails if anything would not close.
 *
 * An operation out of time runs on, and may open more: from the first close
 * on, whatever it registers is closed at once. It is given a while to end, so
 * that this process does not exit between its opening and registering.
 */
export async function runOwned(limitMs, operation) {
  const owned = [];
  const failures = [];
  const late = [];
  let closing = false;
  let settled = false;
  const closeOne = async ({ label, close }) => {
    try {
      await within(CLOSE_LIMIT_MS, `Closing ${label}`, (async () => close())());
    } catch (error) {
      failures.push(error);
      if (!settled) return;
      // Nobody is left to throw to.
      console.error(error);
      process.exitCode ||= 1;
    }
  };
  const own = (label, close) => {
    if (closing) late.push(closeOne({ label, close }));
    else owned.push({ label, close });
  };
  const running = (async () => operation(own))();
  let answer;
  try {
    answer = await within(limitMs, "The check", running);
  } catch (error) {
    failures.push(error);
  }
  closing = true;
  for (const resource of owned.reverse()) await closeOne(resource);
  await within(
    Math.min(limitMs, CLOSE_LIMIT_MS),
    "The abandoned check",
    running,
  ).catch(() => {});
  while (late.length) await late.shift();
  settled = true;
  throwFailures(failures);
  return answer;
}

/** Throw what went wrong, if anything did: one error as it is, or all. */
export function throwFailures(failures) {
  if (failures.length === 0) return;
  if (failures.length === 1) throw failures[0];
  throw new AggregateError(
    failures,
    failures.map((error) => error.message).join("; "),
  );
}
