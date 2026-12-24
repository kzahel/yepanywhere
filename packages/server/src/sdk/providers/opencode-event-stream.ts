/**
 * Longest a prompt waits for its event stream. Past this the turn still runs
 * and its reply arrives through the prompt POST body, without live output.
 */
const CONNECT_LIMIT_MS = 5000;

/**
 * Open the server's `/event` stream. OpenCode does not replay events, so a
 * prompt sent before `settled` can lose the live output of its own turn.
 * Aborting the turn settles it at once; `streamSignal` closes the stream.
 */
export function openOpenCodeEventStream(
  url: string,
  headers: Record<string, string>,
  streamSignal: AbortSignal,
  turnSignal: AbortSignal,
): { response: Promise<Response>; settled: Promise<void> } {
  const response = fetch(url, {
    headers: { Accept: "text/event-stream", ...headers },
    signal: streamSignal,
  });
  const settled = new Promise<void>((resolve) => {
    const limit = setTimeout(() => finish(), CONNECT_LIMIT_MS);
    const finish = () => {
      clearTimeout(limit);
      // The turn's signal lasts the whole session.
      turnSignal.removeEventListener("abort", finish);
      resolve();
    };
    turnSignal.addEventListener("abort", finish);
    if (turnSignal.aborted) finish();
    response.then(finish, finish);
  });
  return { response, settled };
}
