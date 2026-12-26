import { createHash } from "node:crypto";
import type { SessionContentSearchBatch } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { z } from "zod";
import type { GlobalSessionsDeps } from "./global-sessions-deps.js";
import { BoundedAdmission } from "../lib/boundedAdmission.js";
import { SourceVersionedSingleFlight } from "../lib/sourceVersionedSingleFlight.js";
import { getLogger } from "../logging/logger.js";
import type { IssueTextBatch } from "../sessions/issue-text-reader.js";
import { getSessionSources } from "../sessions/provider-resolution.js";
import { readPublicSessionRows } from "../sessions/public-session-catalog.js";
import { ContentSearchCursors } from "./session-content-search-cursor.js";
import { matchContentSearchBatch } from "./session-content-search-matches.js";
import { providerResolutionDeps } from "./session-provider-resolution.js";
import { inOwnFolder } from "../sessions/catalog-identity.js";

const requestSchema = z
  .object({
    sessionId: z.string().min(1).max(256),
    query: z.string().trim().min(1).max(512),
    roles: z
      .array(z.enum(["user", "assistant"]))
      .min(1)
      .max(2),
    after: z.number().finite().optional(),
    before: z.number().finite().optional(),
    cursor: z.string().max(32768).optional(),
    allowRestart: z.boolean().optional(),
    includeSearchText: z.boolean().optional(),
  })
  .refine(
    (r) =>
      r.after === undefined || r.before === undefined || r.after <= r.before,
  );

const MAX_REQUESTS = 64;
const READ_TIMEOUT_MS = 30_000;

function searchBatchBody(
  request: Pick<
    z.infer<typeof requestSchema>,
    "allowRestart" | "includeSearchText"
  >,
  batch: IssueTextBatch,
  matches: SessionContentSearchBatch["matches"],
  nextCursor: string,
): SessionContentSearchBatch {
  return {
    matches,
    ...(request.includeSearchText ? { includesSearchText: true } : {}),
    // A resent copy that does not match leaves the first one's hit alone.
    replacedIds: batch.messages.flatMap((message) =>
      message.resent ? [] : [message.id],
    ),
    ...(request.allowRestart && batch.restarted ? { reset: true } : {}),
    diagnostics: batch.diagnostics,
    cursor: batch.done ? undefined : nextCursor,
    resumeCursor: batch.done ? nextCursor : undefined,
    done: batch.done,
    partial: batch.recordErrors ?? batch.partial,
    bytesRead: batch.bytesRead,
  };
}

/** Pull-driven batches retain no transcript or background job between requests. */
export function createSessionContentSearchRoutes(
  deps: GlobalSessionsDeps,
): Hono {
  const routes = new Hono();
  const cursors = new ContentSearchCursors();
  const reads = new SourceVersionedSingleFlight<string, IssueTextBatch>({
    maxRetainedBytes: 0,
    estimateBytes: () => 0,
    shouldRetain: () => false,
    lastWaiterPolicy: "stop-on-last-waiter",
  });
  // A departed request frees its place in `active` at once, but the read it
  // stopped may still be inside a file operation. Reads therefore hold their
  // own slots until they settle. Each waiting read has an admitted request
  // behind it, so the wait is never longer than MAX_REQUESTS.
  const liveReads = new BoundedAdmission({
    running: MAX_REQUESTS,
    waiting: MAX_REQUESTS,
    perOwner: Number.POSITIVE_INFINITY,
  });
  let active = 0;
  let requestsAbandoned = 0;

  const readBatch = async (
    read: (signal: AbortSignal) => Promise<IssueTextBatch>,
    ownerSignal: AbortSignal,
  ): Promise<IssueTextBatch> => {
    const signal = AbortSignal.any([
      ownerSignal,
      AbortSignal.timeout(READ_TIMEOUT_MS),
    ]);
    const release = await liveReads.acquire("reads", signal);
    if (typeof release === "string") {
      signal.throwIfAborted();
      throw new Error("Content search read queue is full");
    }
    try {
      signal.throwIfAborted();
      return await read(signal);
    } finally {
      release();
    }
  };

  routes.post("/content-search", async (c) => {
    const { signal } = c.req.raw;
    const body = await c.req.json().catch(() => null);
    const parsed = requestSchema.safeParse(body);
    if (!parsed.success)
      return c.json({ error: "Invalid content search" }, 400);
    if (!deps.retainedCollections)
      return c.json({ error: "Session catalog unavailable" }, 503);
    if (active >= MAX_REQUESTS)
      return c.json({ error: "Content search is busy; retry shortly" }, 429);
    const { cursor, ...request } = parsed.data;
    const key = createHash("sha256")
      .update(JSON.stringify(request))
      .digest("hex");
    const resumed = cursor ? cursors.open(key, cursor) : undefined;
    if (resumed === null)
      return c.json(
        {
          error:
            "Search cursor expired or does not match this query; restart search",
        },
        400,
      );
    active++;
    try {
      // Rows are stored under native ids; requests name the public one.
      const readSessions = () =>
        readPublicSessionRows(
          deps.retainedCollections!,
          request.sessionId,
          deps.sessionMetadataService,
        );
      const [session] = await readSessions();
      if (!session)
        return c.json({ error: "Session not found in catalog" }, 404);
      if (
        !request.allowRestart &&
        resumed &&
        !resumed.tail &&
        resumed.sourceVersion &&
        resumed.sourceVersion !== session.sourceVersion
      )
        return c.json({ error: "Transcript changed; restart search" }, 409);
      const provider = session.provider ?? session.catalogFamily;
      const project = await deps.scanner.getProject(
        inOwnFolder(session).projectId,
      );
      if (!project) return c.json({ error: "Project unavailable" }, 404);
      const sources = getSessionSources(
        { ...project, provider },
        providerResolutionDeps(deps),
        provider,
      );
      const reader = sources[0]?.reader;
      // The resolved reader answers availability; `providerSupportsBoundedTurnSearch`
      // is the advertised hint clients pre-exclude with, not a second server guard.
      if (!reader?.readIssueTextBatch) {
        return c.json({
          matches: [],
          done: true,
          partial: true,
          bytesRead: 0,
          unavailable: `Bounded turn search is unavailable for ${provider}`,
        } satisfies SessionContentSearchBatch);
      }
      const result = await reads.run({
        key: JSON.stringify([session.sessionId, resumed?.reader]),
        sourceVersion: session.sourceVersion,
        signal,
        compute: (_previous, ownerSignal) =>
          readBatch(
            (readSignal) =>
              reader.readIssueTextBatch!(session.nativeSessionId, {
                cursor: resumed?.reader,
                signal: readSignal,
                maxRecords: 128,
              }),
            ownerSignal,
          ),
        isCurrent: async (version) =>
          request.allowRestart ||
          (await readSessions()).some((row) => row.sourceVersion === version),
      });
      signal.throwIfAborted();
      if (
        result.status === "stale" ||
        (!request.allowRestart && resumed?.reader && result.value.restarted)
      )
        return c.json({ error: "Transcript changed; restart search" }, 409);
      const batch = result.value;
      const { matches, ordinal } = matchContentSearchBatch(
        batch.messages,
        request,
        batch.restarted ? 0 : (resumed?.ordinal ?? 0),
      );
      const nextCursor = cursors.seal(key, {
        reader: batch.cursor,
        ordinal,
        sourceVersion: session.sourceVersion,
        tail: batch.done,
      });
      return c.json(searchBatchBody(request, batch, matches, nextCursor));
    } catch (error) {
      if (!signal.aborted) throw error;
      requestsAbandoned++;
      const { stoppedWork, inFlight } = reads.getStats();
      getLogger().debug(
        { readsStopped: stoppedWork, requestsAbandoned, liveReads: inFlight },
        "CONTENT_SEARCH: request abandoned",
      );
      return new Response(null, { status: 499 });
    } finally {
      active--;
    }
  });
  return routes;
}
