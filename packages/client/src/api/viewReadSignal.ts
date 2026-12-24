import { requestDeadlineSignal } from "./requestDeadline";

/**
 * The signal for a read that a view can abandon. A direct request that brings
 * its own signal loses the shared API deadline, so this one ends with either:
 * leaving the view, or a server that has stopped answering.
 */
export function viewReadSignal(
  view: AbortSignal | undefined,
): AbortSignal | undefined {
  if (!view || view.aborted) return view;
  const deadline = requestDeadlineSignal(undefined);
  if (!deadline) return view;
  const read = new AbortController();
  for (const source of [view, deadline]) {
    source.addEventListener("abort", () => read.abort(source.reason), {
      once: true,
      signal: read.signal,
    });
  }
  return read.signal;
}
