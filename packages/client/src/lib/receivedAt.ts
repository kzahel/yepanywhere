/**
 * When this client received a parsed value, for carriers that lose that time:
 * a collection stream republishes its whole window for one changed row, and a
 * session read is merged into the session it refreshes. Every response parses
 * to new objects, so an unchanged value read again has its new time.
 */
const times = new WeakMap<object, number>();

export function noteReceived<T extends object>(value: T, at = Date.now()): T {
  times.set(value, at);
  return value;
}

export function receivedAt(value: object): number | undefined {
  return times.get(value);
}

let latest = 0;

/**
 * The time, later on every call, so that a read's start and a live event can
 * be put in order even within one millisecond.
 */
export function nextInstant(): number {
  latest = Math.max(Date.now(), latest + 1);
  return latest;
}
