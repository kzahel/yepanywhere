import type { MiddlewareHandler } from "hono";
import { getLogger } from "../logging/logger.js";

const SESSION_LIST_SLOW_LOG_MS = 1000;
const SESSION_LIST_PENDING_LOG_MS = 10_000;

let pendingSessionListRequests = 0;

/**
 * Record session-list requests that are slow, or still unanswered.
 *
 * The sidebar and inbox are empty until these routes answer, and a request
 * that outlives its server leaves no completion record at all, so a pending
 * one is reported while it is still pending.
 */
export function sessionListTiming(route: string): MiddlewareHandler {
  return async (c, next) => {
    const start = performance.now();
    const request = {
      route,
      path: c.req.path,
      summaryMode: c.req.query("summaryMode") ?? "complete",
    };
    const elapsedMs = () => Math.round(performance.now() - start);
    pendingSessionListRequests++;
    const pendingTimer = setTimeout(() => {
      getLogger().warn(
        {
          event: "session_list_pending",
          ...request,
          elapsedMs: elapsedMs(),
          pendingRequests: pendingSessionListRequests,
        },
        "SESSION_LIST: request still pending",
      );
    }, SESSION_LIST_PENDING_LOG_MS);
    pendingTimer.unref();
    try {
      await next();
    } finally {
      clearTimeout(pendingTimer);
      pendingSessionListRequests--;
      const durationMs = elapsedMs();
      // Hono hands a handler's throw to the app error handler, not to us.
      const failed = c.error !== undefined;
      if (failed || durationMs >= SESSION_LIST_SLOW_LOG_MS) {
        getLogger().warn(
          {
            event: "session_list_slow",
            ...request,
            durationMs,
            outcome: failed
              ? c.req.raw.signal.aborted
                ? "aborted"
                : "error"
              : c.res.status,
            pendingRequests: pendingSessionListRequests,
          },
          "SESSION_LIST: slow request",
        );
      }
    }
  };
}
