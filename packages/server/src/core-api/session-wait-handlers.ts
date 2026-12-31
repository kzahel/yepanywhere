import { createHash } from "node:crypto";
import type { z } from "zod";
import {
  SessionWaitStoreError,
  type SessionWait,
  type SessionWaitResolution,
  type SessionWaitStore,
} from "../session-waits/index.js";
import { waitIdSchema } from "./command-contracts.js";
import type { Operation } from "./contracts.js";
import { CoreApiError } from "./errors.js";
import {
  assertKeepAliveAccess,
  assertWaitAccess,
  canReadWaits,
  type WaitReader,
} from "./session-wait-access.js";
import {
  createWaitCommand,
  resolveWaitCommand,
  type SessionWaitSummary,
  updateWaitCommand,
  type WaitOperation,
  waitOperations,
  waitsQuery,
} from "./session-wait-contracts.js";

const waitOperationIds: ReadonlySet<string> = new Set(
  waitOperations.map((operation) => operation.id),
);
export const isWaitOperation = (
  operation: Operation,
): operation is WaitOperation => waitOperationIds.has(operation);

/** Retry keys are remembered for the server process, like command receipts. */
const MAX_REMEMBERED_REQUESTS = 256;
const MAX_DETAIL_WAITS = 8;

interface WaitRequestContext extends WaitReader {
  sessionId: string;
  waitId?: string;
  query?: Record<string, string | undefined>;
  body?: unknown;
  signal?: AbortSignal;
  /** The session as this caller may see it; throws its v0 lookup error. */
  readSession(): Promise<{ id: string }>;
}

function parse<Output>(
  schema: z.ZodType<Output>,
  input: unknown,
  field?: string,
): Output {
  const parsed = schema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const at = [...(field ? [field] : []), ...(issue?.path ?? [])].join(".");
  const path = at ? `${at}: ` : "";
  throw new CoreApiError(
    "invalid_request",
    `Invalid wait request; ${path}${issue?.message ?? "inspect this operation's schema"}`,
    400,
  );
}

function translate(error: unknown): unknown {
  if (error instanceof SessionWaitStoreError)
    return new CoreApiError(
      error.code,
      error.message,
      error.code === "wait_not_found" ? 404 : 409,
    );
  if (error instanceof RangeError)
    return new CoreApiError("invalid_request", error.message, 400);
  return error;
}

const summarize = (wait: SessionWait): SessionWaitSummary => ({
  waitId: wait.waitId,
  source: wait.source,
  label: wait.label,
  summary: wait.summary,
  createdAt: wait.createdAt,
  expectedAt: wait.expectedAt,
  expiresAt: wait.expiresAt,
  overdue: wait.overdue,
  keepAlive: wait.keepAlive,
});

/** v0 session waits over the durable store. */
export class SessionWaitApi {
  // Bounded to MAX_REMEMBERED_REQUESTS. Store writes are synchronous, so an
  // entry exists only once its write is done.
  private readonly requests = new Map<
    string,
    { hash: string; response: SessionWait }
  >();

  constructor(private readonly store: SessionWaitStore) {}

  async handle(operation: WaitOperation, context: WaitRequestContext) {
    assertWaitAccess(operation, context, context.sessionId);
    const run = this.prepare(operation, context);
    const session = await context.readSession();
    // Authority can end while the session is looked up, and it is the session
    // found, under its own id, whose waits this touches.
    context.signal?.throwIfAborted();
    assertWaitAccess(operation, context, session.id);
    try {
      return run(session.id);
    } catch (error) {
      throw translate(error);
    }
  }

  /** Settles what an admitted input answers, under that input's authority. */
  resolveByInput(
    sessionId: string,
    waitIds: readonly string[],
    inputId: string,
  ) {
    this.store.resolveByInput(sessionId, waitIds, inputId);
  }

  /**
   * Settles what a delivered session wake reports finished. Ids that are
   * unknown or already settled are skipped.
   */
  resolveByWake(
    sessionId: string,
    waitIds: readonly string[],
    status: SessionWaitResolution,
    outcome?: string,
  ) {
    this.store.resolveNamed(sessionId, waitIds, status, { outcome });
  }

  /** Pending counts of the sessions whose waits this caller may read. */
  readableCounts(
    reader: WaitReader,
    sessionIds: readonly string[],
  ): Map<string, number> {
    const readable = [...new Set(sessionIds)].filter((id) =>
      canReadWaits(reader, id),
    );
    const counts = this.store.pendingCounts(readable);
    return new Map(readable.map((id) => [id, counts.get(id) ?? 0]));
  }

  /** Adds each session's pending count where this caller may read it. */
  withCounts<Item extends { id: string }>(
    reader: WaitReader,
    items: readonly Item[],
  ): (Item & { pendingWaitCount?: number })[] {
    const counts = this.readableCounts(
      reader,
      items.map((item) => item.id),
    );
    return items.map((item) => {
      const pendingWaitCount = counts.get(item.id);
      return pendingWaitCount === undefined
        ? item
        : { ...item, pendingWaitCount };
    });
  }

  withDetail<Item extends { id: string }>(reader: WaitReader, item: Item) {
    if (!canReadWaits(reader, item.id)) return item;
    return {
      ...this.withCounts(reader, [item])[0]!,
      pendingWaits: this.store
        .pending(item.id, MAX_DETAIL_WAITS)
        .map(summarize),
    };
  }

  /** Changes with any edit to the session's pending waits, listed or not. */
  revision(reader: WaitReader, sessionId: string): string | undefined {
    return canReadWaits(reader, sessionId)
      ? this.store.pendingRevision(sessionId)
      : undefined;
  }

  /** Validates the request, so a malformed one costs no session lookup. */
  private prepare(
    operation: WaitOperation,
    context: WaitRequestContext,
  ): (sessionId: string) => unknown {
    const waitId =
      operation === "updateWait" || operation === "resolveWait"
        ? parse(waitIdSchema, context.waitId, "waitId")
        : "";
    switch (operation) {
      case "waits": {
        const query = parse(waitsQuery, context.query ?? {});
        return (sessionId) =>
          this.store.list(sessionId, {
            status: query.status,
            limit: Number(query.limit ?? 50),
            offset: Number(query.cursor ?? 0),
          });
      }
      case "createWait": {
        const body = parse(createWaitCommand, context.body);
        const { requestId, ...wait } = body;
        assertKeepAliveAccess(context, wait.keepAlive);
        return (sessionId) =>
          this.once(context, requestId, [operation, sessionId, wait], () =>
            this.store.put(sessionId, wait),
          );
      }
      case "updateWait": {
        const { requestId, ...fields } = parse(updateWaitCommand, context.body);
        assertKeepAliveAccess(context, fields.keepAlive);
        return (sessionId) =>
          this.once(
            context,
            requestId,
            [operation, sessionId, waitId, fields],
            () => this.store.update(sessionId, waitId, fields),
          );
      }
      case "resolveWait": {
        const { requestId, ...result } = parse(
          resolveWaitCommand,
          context.body,
        );
        return (sessionId) =>
          this.once(
            context,
            requestId,
            [operation, sessionId, waitId, result],
            () =>
              this.store.resolve(
                sessionId,
                waitId,
                result.status,
                result.outcome,
              ),
          );
      }
    }
  }

  /** Failures are not remembered, since they changed nothing. */
  private once(
    { caller, launch }: WaitRequestContext,
    requestId: string,
    request: unknown,
    execute: () => SessionWait,
  ): SessionWait {
    const scope =
      caller.kind === "peer"
        ? ["peer", caller.serverId, caller.sourceSessionId]
        : ["operator", launch?.id];
    const key = JSON.stringify([scope, requestId]);
    const hash = createHash("sha256")
      .update(JSON.stringify(request))
      .digest("hex");
    const previous = this.requests.get(key);
    if (previous) {
      if (previous.hash !== hash)
        throw new CoreApiError(
          "request_id_conflict",
          "Idempotency-Key already names a different wait request",
          409,
        );
      return previous.response;
    }
    const response = execute();
    if (this.requests.size >= MAX_REMEMBERED_REQUESTS)
      this.requests.delete(this.requests.keys().next().value!);
    this.requests.set(key, { hash, response });
    return response;
  }
}
