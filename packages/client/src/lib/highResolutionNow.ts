/** Monotonic render timing, or wall time where `performance` is missing. */
export function highResolutionNowMs(): number {
  return typeof performance !== "undefined" &&
    typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}
