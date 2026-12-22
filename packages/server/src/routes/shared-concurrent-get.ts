import type { Context } from "hono";
import { actingUsername } from "../auth/limitedLaunchPolicy.js";

interface SharedResponse {
  status: number;
  headers: [string, string][];
  body: string;
}

/**
 * Serve identical concurrent GETs from one run of `handler`.
 *
 * Several tabs showing one session ask for the same read in the same instant,
 * and each ran the whole read. Callers that arrive while the same user's read
 * of the same path and query is in flight receive a copy of its response;
 * nothing is kept once it settles. Use only where the response depends on
 * nothing but the acting user, path and query, since authorization has already
 * run for each caller.
 */
export function sharedConcurrentGet<C extends Context>(
  handler: (c: C) => Promise<Response>,
): (c: C) => Promise<Response> {
  const inFlight = new Map<string, Promise<SharedResponse>>();
  return async (c) => {
    const url = new URL(c.req.url);
    const key = `${actingUsername(c) ?? ""}\0${url.pathname}${url.search}`;
    let shared = inFlight.get(key);
    if (!shared) {
      shared = handler(c)
        .then(async (response) => ({
          status: response.status,
          headers: [...response.headers],
          body: await response.text(),
        }))
        .finally(() => inFlight.delete(key));
      inFlight.set(key, shared);
    }
    const { status, headers, body } = await shared;
    // 204 and 304 carry no body, and Response refuses one for them.
    return new Response(status === 204 || status === 304 ? null : body, {
      status,
      headers,
    });
  };
}
