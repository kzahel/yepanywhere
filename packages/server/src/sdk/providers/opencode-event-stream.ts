/**
 * Longest a prompt waits for its event stream. Past this the turn still runs
 * and its reply arrives through the prompt POST body, without live output.
 */
const CONNECT_LIMIT_MS = 5000;

/**
 * Open the server's `/event` stream. OpenCode does not replay events, so a
 * prompt sent before `settled` can lose the live output of its own turn.
 */
export function openOpenCodeEventStream(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): { response: Promise<Response>; settled: Promise<void> } {
  const response = fetch(url, {
    headers: { Accept: "text/event-stream", ...headers },
    signal,
  });
  const settled = new Promise<void>((resolve) => {
    const limit = setTimeout(resolve, CONNECT_LIMIT_MS);
    const finish = () => {
      clearTimeout(limit);
      resolve();
    };
    response.then(finish, finish);
  });
  return { response, settled };
}
