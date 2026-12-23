/**
 * When this client received a parsed value, for values whose carrier reports
 * no read time of its own: a collection stream republishes its whole window
 * for one changed row, and a session read keeps an unchanged child list.
 */
const times = new WeakMap<object, number>();

/** Dates `value` at its first sighting and returns that time. */
export function noteReceived(value: object): number {
  let at = times.get(value);
  if (at === undefined) {
    at = Date.now();
    times.set(value, at);
  }
  return at;
}

export function receivedAt(value: object): number | undefined {
  return times.get(value);
}
