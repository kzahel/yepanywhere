import type { Context, MiddlewareHandler } from "hono";
import { routePath } from "hono/route";
import { CoreApiError } from "../core-api/errors.js";
import { getLogger } from "../logging/logger.js";
import type { RetainedQueryPhases } from "../services/session-list-phases.js";

const SESSION_LIST_SLOW_LOG_MS = 1000;
const SESSION_LIST_PENDING_LOG_MS = 10_000;

let pendingSessionListRequests = 0;

/** Which read answered a list request, and where a retained one spent time. */
export interface SessionListPhases extends Partial<RetainedQueryPhases> {
  /** True when a walk over provider history answered, not the retained index. */
  legacyFallback: boolean;
}

const phasesByRequest = new WeakMap<Context, SessionListPhases>();

/** Call before the read starts too, so a pending record says which read it is. */
export function recordSessionListPhases(
  c: Context,
  phases: SessionListPhases,
): void {
  phasesByRequest.set(c, phases);
}

function loggedPhases(c: Context) {
  const phases = phasesByRequest.get(c);
  if (!phases) return {};
  const { syncMs, selectMs, hydrateMs, legacyFallback } = phases;
  return {
    legacyFallback,
    ...(syncMs !== undefined ? { syncMs: Math.round(syncMs) } : {}),
    ...(selectMs !== undefined ? { selectMs: Math.round(selectMs) } : {}),
    ...(hydrateMs !== undefined ? { hydrateMs: Math.round(hydrateMs) } : {}),
  };
}

/**
 * Record session-list requests that are slow, or still unanswered.
 *
 * The sidebar and inbox are empty until these routes answer, and a request
 * that outlives its server leaves no completion record at all, so a pending
 * one is reported while it is still pending.
 *
 * `path` is the route's template: a project ID in the real path encodes the
 * project's directory.
 */
export function sessionListTiming(route: string): MiddlewareHandler {
  return async (c, next) => {
    const start = performance.now();
    const summaryMode =
      c.req.query("summaryMode") === "retained" ? "retained" : "complete";
    const elapsedMs = () => Math.round(performance.now() - start);
    pendingSessionListRequests++;
    const pendingTimer = setTimeout(() => {
      getLogger().warn(
        {
          event: "session_list_pending",
          route,
          path: routePath(c),
          summaryMode,
          ...loggedPhases(c),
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
      // Hono hands a handler's throw to the app error handler, not to us. The
      // core API also throws its ordinary answers, such as a 404.
      const failed =
        c.error !== undefined && !(c.error instanceof CoreApiError);
      if (failed || durationMs >= SESSION_LIST_SLOW_LOG_MS) {
        getLogger().warn(
          {
            event: "session_list_slow",
            route,
            path: routePath(c),
            summaryMode,
            durationMs,
            ...loggedPhases(c),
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
