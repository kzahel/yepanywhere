import { createHash } from "node:crypto";
import { z } from "zod";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { ProcessEvent } from "../supervisor/types.js";
import type { BusEvent, EventBus } from "../watcher/EventBus.js";
import { followQuery } from "./conversation.js";
import { CoreApiError } from "./errors.js";

/** Matches conversation/follow's initial acquisition limit (<= 8s total request). */
export const SESSION_FOLLOW_INITIAL_DEADLINE_MS = 4000;

export const sessionFollowQuery = z
  .object({
    after: z
      .string()
      .regex(/^s1\.[a-f0-9]{64}$/)
      .optional()
      .describe(
        "Opaque cursor returned by this same server and session follow response. Changed or foreign cursors return current full session detail.",
      ),
    waitMs: followQuery.shape.waitMs,
  })
  .strict();
export type SessionFollowQuery = z.infer<typeof sessionFollowQuery>;

export interface SessionFollowResponse<T> {
  cursor: string;
  changed: boolean;
  session: T | null;
}

const RELEVANT_PROCESS_EVENTS = new Set<ProcessEvent["type"]>([
  "state-change",
  "liveness-update",
  "deferred-queue",
  "mode-change",
  "mode-applied",
  "configuration-applied",
  "model-resolved",
  "complete",
  "terminated",
]);

const RELEVANT_BUS_EVENTS = new Set<BusEvent["type"]>([
  "session-status-changed",
  "process-state-changed",
  "session-provider-phase-changed",
  "process-terminated",
  "session-metadata-changed",
  "session-aborted",
  "session-updated",
]);

/**
 * Hash stable session detail fields (excluding volatile updatedAt timestamps so
 * transcript file writes during a turn do not wake state followers spuriously).
 */
export function sessionFollowCursor(
  serverId: string,
  session: Record<string, unknown>,
): string {
  const { updatedAt: _updatedAt, ...stable } = session;
  return (
    "s1." +
    createHash("sha256")
      .update(JSON.stringify([serverId, stable]))
      .digest("hex")
  );
}

/**
 * Subscribe to in-memory session state/config changes without reading
 * transcripts or holding a process viewer retention ref.
 */
export function createSessionStateSubscriber(deps: {
  supervisor?: Pick<Supervisor, "getProcessForSession">;
  eventBus?: Pick<EventBus, "subscribe">;
}): (sessionId: string, onChange: () => void) => () => void {
  return (sessionId, onChange) => {
    let closed = false;
    let process: Process | undefined;
    let unsubProcess: (() => void) | undefined;
    let unsubBus: (() => void) | undefined;

    const cleanup = () => {
      if (closed) return;
      closed = true;
      try {
        unsubBus?.();
      } finally {
        unsubProcess?.();
      }
    };

    const attach = () => {
      if (closed) return;
      const next = deps.supervisor?.getProcessForSession(sessionId);
      if (next === process) return;
      unsubProcess?.();
      unsubProcess = undefined;
      process = next;
      if (!next) return;
      unsubProcess = next.subscribe((event) => {
        if (closed) return;
        if (RELEVANT_PROCESS_EVENTS.has(event.type)) onChange();
      });
    };

    try {
      attach();
      unsubBus = deps.eventBus?.subscribe((event) => {
        if (closed) return;
        if (
          event.type === "session-created" &&
          event.session.id === sessionId
        ) {
          attach();
          onChange();
          return;
        }
        if (
          RELEVANT_BUS_EVENTS.has(event.type) &&
          "sessionId" in event &&
          event.sessionId === sessionId
        ) {
          if (
            event.type === "session-status-changed" ||
            event.type === "process-terminated"
          )
            attach();
          onChange();
        }
      });
    } catch (error) {
      cleanup();
      throw error;
    }

    return cleanup;
  };
}

/**
 * Subscribe before reading, then hold at most one bounded response per request.
 * Never opens conversation sources or reads transcripts. Initial acquisition has
 * a separate four-second deadline so stalled catalog reads release all demand.
 */
export function followSession<T extends Record<string, unknown>>(
  serverId: string,
  readSession: () => Promise<T>,
  subscribe: ((onChange: () => void) => () => void) | undefined,
  query: SessionFollowQuery,
  signal?: AbortSignal,
): Promise<SessionFollowResponse<T>> {
  return new Promise((resolve, reject) => {
    let release: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    let inFlight = false;
    let pending = false;
    let waiting = false;
    let latestCursor: string | undefined;
    const waitMs = Number(query.waitMs ?? 4000);

    const finish = (result?: SessionFollowResponse<T>, error?: unknown) => {
      if (done) return;
      done = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal?.removeEventListener("abort", abort);
      const cleanup = release;
      release = undefined;
      try {
        cleanup?.();
      } catch {
        // Subscription cleanup must not mask the settled result.
      }
      if (error !== undefined) reject(error);
      else resolve(result!);
    };

    const abort = () =>
      finish(
        undefined,
        signal?.reason instanceof CoreApiError
          ? signal.reason
          : new CoreApiError(
              "controller_unavailable",
              "Session wait was cancelled or its owner closed",
              503,
            ),
      );

    const check = async () => {
      if (done) return;
      if (inFlight) {
        pending = true;
        return;
      }
      inFlight = true;
      try {
        do {
          pending = false;
          const session = await readSession();
          if (done) return;
          const cursor = sessionFollowCursor(serverId, session);
          latestCursor = cursor;
          if (cursor !== query.after) {
            finish({ cursor, changed: true, session });
            return;
          }
          if (waitMs === 0) {
            finish({ cursor, changed: false, session: null });
            return;
          }
          if (!waiting) {
            waiting = true;
            if (timer !== undefined) clearTimeout(timer);
            timer = setTimeout(() => {
              finish({
                cursor: latestCursor!,
                changed: false,
                session: null,
              });
            }, waitMs);
          }
        } while (pending && !done);
      } catch (error) {
        finish(undefined, error);
      } finally {
        inFlight = false;
      }
    };

    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) {
      abort();
      return;
    }

    timer = setTimeout(() => {
      finish(
        undefined,
        new CoreApiError(
          "controller_unavailable",
          "Session detail could not be acquired before its deadline",
          503,
        ),
      );
    }, SESSION_FOLLOW_INITIAL_DEADLINE_MS);

    try {
      release = subscribe?.(() => {
        void check();
      });
      if (done) {
        release?.();
        release = undefined;
        return;
      }
      void check();
    } catch (error) {
      finish(undefined, error);
    }
  });
}
