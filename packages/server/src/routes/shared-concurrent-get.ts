import type { Context } from "hono";
import { actingUsername } from "../auth/limitedLaunchPolicy.js";
import { SharedReads } from "../lib/sharedReads.js";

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
 * query share a run that has not started ({@link SharedReads}). Use only where
 * the response depends on nothing but the acting user, path and query, since
 * authorization has already run for each caller.
 */
export function sharedConcurrentGet<C extends Context>(
  handler: (c: C) => Promise<Response>,
): (c: C) => Promise<Response> {
  const reads = new SharedReads<SharedResponse>();
  return async (c) => {
    const url = new URL(c.req.url);
    const key = `${actingUsername(c) ?? ""}\0${url.pathname}${url.search}`;
    const { status, headers, body } = await reads.run(key, async () => {
      const response = await handler(c);
      return {
        status: response.status,
        headers: [...response.headers],
        body: await response.text(),
      };
    });
    // 204 and 304 carry no body, and Response refuses one for them.
    return new Response(status === 204 || status === 304 ? null : body, {
      status,
      headers,
    });
  };
}
