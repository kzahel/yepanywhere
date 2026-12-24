import type { Context } from "hono";
import { actingUsername } from "../auth/limitedLaunchPolicy.js";

interface SharedResponse {
  status: number;
  headers: [string, string][];
  body: string;
}

/**
 * Serve identical concurrent GETs from shared runs of `handler`.
 *
 * Several tabs showing one session ask for the same read in the same instant,
 * and each ran the whole read. The same user's requests for the same path and
 * query share a run that has not started. A run in flight may already have
 * loaded its source, so a caller arriving then waits for the next run instead:
 * nobody is answered from before a change they were told about. A herd that
 * keeps arriving during a run therefore costs that run and one more, and
 * nothing is kept once a run settles. Use only where the response depends on
 * nothing but the acting user, path and query, since authorization has already
 * run for each caller.
 */
export function sharedConcurrentGet<C extends Context>(
  handler: (c: C) => Promise<Response>,
): (c: C) => Promise<Response> {
  const waiting = new Map<string, Promise<SharedResponse>>();
  const running = new Map<string, Promise<SharedResponse>>();

  const enqueue = (key: string, c: C): Promise<SharedResponse> => {
    const read = async (): Promise<SharedResponse> => {
      const response = await handler(c);
      return {
        status: response.status,
        headers: [...response.headers],
        body: await response.text(),
      };
    };
    // An idle key waits out the current event-loop turn, so requests that
    // arrived together share the first run.
    const ready =
      running.get(key)?.then(
        () => undefined,
        () => undefined,
      ) ?? new Promise<void>((resolve) => setImmediate(resolve));
    const shared = ready
      .then(() => {
        waiting.delete(key);
        running.set(key, shared);
        return read();
      })
      .finally(() => {
        if (running.get(key) === shared) running.delete(key);
      });
    waiting.set(key, shared);
    return shared;
  };

  return async (c) => {
    const url = new URL(c.req.url);
    const key = `${actingUsername(c) ?? ""}\0${url.pathname}${url.search}`;
    const { status, headers, body } = await (waiting.get(key) ??
      enqueue(key, c));
    // 204 and 304 carry no body, and Response refuses one for them.
    return new Response(status === 204 || status === 304 ? null : body, {
      status,
      headers,
    });
  };
}
