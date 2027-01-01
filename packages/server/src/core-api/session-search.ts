import type { z } from "zod";
import {
  type ContentSearchFilter,
  matchContentSearchBatch,
} from "../routes/session-content-search-matches.js";
import type {
  IssueReadOptions,
  IssueTextBatch,
} from "../sessions/issue-text-types.js";
import { providerCatalogFamily } from "../sessions/provider-catalog-family.js";
import type {
  TranscriptFile,
  TranscriptLineMatch,
} from "../sessions/transcript-file-search.js";
import type { ApiSession, ApiSessionSearch } from "./contracts.js";
import { CoreApiError } from "./errors.js";
import { type ApiPrincipal, callerSignal } from "./peer-policy.js";
import type { ApiReadInput } from "./read-port.js";
import {
  MATCHES_PER_SESSION,
  SEARCH_DEFAULT_HOURS,
  SEARCH_DEFAULT_LIMIT,
  sessionSearchQuery,
} from "./session-search-contracts.js";
import { sessionFilter, unambiguousSessions } from "./session-visibility.js";
import type { CoreApiSources } from "./sources.js";

/** Leaves room to answer within the controller's 10 s and a peer's 12 s. */
const PAGE_MS = 6_000;
const BATCH_RECORDS = 2_000;

type Item = ApiSessionSearch["items"][number];
type Match = Item["matches"][number];
type Coverage = ApiSessionSearch["coverage"];
type Query = z.infer<typeof sessionSearchQuery>;

/** Reads what the user and the agent wrote in one session, a batch at a time. */
type SessionTextRead = (options: IssueReadOptions) => Promise<IssueTextBatch>;

/** What a server supplies for searching; see `createSessionSearchSource`. */
export interface SessionSearchSource {
  /** Undefined when the session's provider has no bounded text reader. */
  open(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<SessionTextRead | undefined>;
  files(
    family: string | undefined,
    sinceMs: number,
    signal: AbortSignal,
  ): Promise<TranscriptFile[]>;
  searchFile(
    path: string,
    query: string,
    range: { since: number; before: number },
    signal: AbortSignal,
  ): AsyncIterable<TranscriptLineMatch>;
  /** The YA session of a provider's own session id. */
  sessionIdOf(file: TranscriptFile): string | undefined;
}

interface Search {
  query: Query;
  range: { since: number; before: number };
  signal: AbortSignal;
  coverage: Coverage;
}

/** Keeps the latest few matches and counts them all. */
class Latest {
  count = 0;
  readonly kept: Match[] = [];
  add(match: Match) {
    this.count++;
    this.kept.push(match);
    if (this.kept.length > MATCHES_PER_SESSION) this.kept.shift();
  }
}

async function searchMessages(
  source: SessionSearchSource,
  session: ApiSession,
  { query, range, signal, coverage }: Search,
): Promise<Latest> {
  const found = new Latest();
  const read = await source.open(session.id, signal);
  if (!read) {
    if (!coverage.titleOnly.includes(session.provider))
      coverage.titleOnly.push(session.provider);
    return found;
  }
  const filter: ContentSearchFilter = {
    query: query.q,
    roles: query.role ? [query.role] : ["user", "assistant"],
    after: range.since,
    before: range.before,
  };
  let batch: IssueTextBatch | undefined;
  do {
    batch = await read({
      cursor: batch?.cursor,
      signal,
      maxRecords: BATCH_RECORDS,
    });
    for (const hit of matchContentSearchBatch(batch.messages, filter, 0)
      .matches)
      found.add({
        field: hit.role,
        messageId: hit.id,
        timestamp: hit.timestamp,
        preview: hit.preview,
      });
  } while (!batch.done);
  if (batch.recordErrors) coverage.unread.push(session.id);
  return found;
}

async function searchSession(
  source: SessionSearchSource,
  session: ApiSession,
  search: Search,
): Promise<Item | undefined> {
  const { q, role } = search.query;
  const title =
    !role && session.title?.toLowerCase().includes(q.toLowerCase())
      ? [{ field: "title" as const, preview: session.title.slice(0, 240) }]
      : [];
  const found = await searchMessages(source, session, search);
  if (!title.length && !found.count) return undefined;
  return {
    sessionId: session.id,
    projectId: session.projectId,
    provider: session.provider,
    title: session.title,
    updatedAt: session.updatedAt,
    matches: [...title, ...found.kept],
    matchCount: title.length + found.count,
  };
}

async function searchFile(
  source: SessionSearchSource,
  file: TranscriptFile,
  { query, range, signal }: Search,
): Promise<Item | undefined> {
  const found = new Latest();
  for await (const match of source.searchFile(
    file.path,
    query.q,
    range,
    signal,
  ))
    found.add({ field: "raw", ...match });
  return found.count
    ? {
        sessionId: source.sessionIdOf(file) ?? file.nativeId,
        provider: file.family,
        updatedAt: new Date(file.modifiedMs).toISOString(),
        file: file.path,
        matches: found.kept,
        matchCount: found.count,
      }
    : undefined;
}

/** A session or file to search, with its place in the order: newest first. */
interface Candidate {
  name: string;
  changedMs: number;
  read(): Promise<Item | undefined>;
}

const newestFirst = (
  a: Pick<Candidate, "changedMs" | "name">,
  b: Pick<Candidate, "changedMs" | "name">,
) => b.changedMs - a.changedMs || a.name.localeCompare(b.name);

/**
 * The candidates after a cursor. It names the last one searched rather than
 * counting, because running sessions keep moving to the front.
 */
function remaining(candidates: Candidate[], cursor: string | undefined) {
  const sorted = candidates.sort(newestFirst);
  if (!cursor) return sorted;
  const colon = cursor.indexOf(":");
  const last = {
    changedMs: Number(cursor.slice(0, colon)),
    name: cursor.slice(colon + 1),
  };
  return sorted.filter((candidate) => newestFirst(last, candidate) < 0);
}

/**
 * Searches candidates in order until the page is full or its time is up. One
 * cut off by the time is searched again by the next page, unless it was this
 * page's first: it is then reported as unread, so that paging always advances.
 */
async function searchPage(
  all: Candidate[],
  search: Search,
  caller: AbortSignal | undefined,
): Promise<Pick<ApiSessionSearch, "items" | "nextCursor">> {
  const { query, signal, coverage } = search;
  coverage.candidates = all.length;
  const candidates = remaining(all, query.cursor);
  const limit = Number(query.limit ?? SEARCH_DEFAULT_LIMIT);
  const items: Item[] = [];
  let next = 0;
  for (; next < candidates.length && items.length < limit; next++) {
    if (signal.aborted && next > 0) break;
    const candidate = candidates[next]!;
    try {
      const item = await candidate.read();
      if (item) items.push(item);
    } catch {
      caller?.throwIfAborted();
      if (signal.aborted && next > 0) break;
      coverage.unread.push(candidate.name);
    }
    coverage.searched++;
  }
  const last = candidates[next - 1];
  return {
    items,
    nextCursor:
      last && next < candidates.length
        ? `${last.changedMs}:${last.name}`
        : null,
  };
}

function parseQuery(caller: ApiPrincipal, input: ApiReadInput): Query {
  const parsed = sessionSearchQuery.safeParse(input.query ?? {});
  if (!parsed.success)
    throw new CoreApiError(
      "invalid_request",
      `Invalid search: ${parsed.error.issues.map(({ path, message }) => `${path.join(".") || "query"}: ${message}`).join("; ")}`,
      400,
    );
  const query = parsed.data;
  if (query.raw && caller.kind !== "superuser")
    throw new CoreApiError(
      "forbidden",
      "Only an operator of this server may search raw transcripts",
      403,
    );
  if (query.raw && (query.projectId || query.role))
    throw new CoreApiError(
      "invalid_request",
      "raw does not know a record's project or author; leave out projectId and role",
      400,
    );
  return query;
}

async function candidateSessions(
  sources: CoreApiSources,
  caller: ApiPrincipal,
  query: Query,
  since: number,
  signal: AbortSignal | undefined,
) {
  const { items, catalog } = await sources.sessions(signal);
  const hidden =
    caller.kind === "limited"
      ? await sources.hiddenProjects?.(caller.username)
      : undefined;
  const allowed = sessionFilter(caller, { projectId: query.projectId });
  return {
    catalog,
    sessions: unambiguousSessions(items).filter(
      (session) =>
        allowed(session) &&
        !hidden?.has(session.projectId) &&
        (!query.provider || session.provider === query.provider) &&
        Date.parse(session.updatedAt) >= since,
    ),
  };
}

/** Finds text in the sessions this caller may read, newest session first. */
export async function searchApiSessions(
  sources: CoreApiSources,
  caller: ApiPrincipal,
  input: ApiReadInput,
  now = Date.now(),
): Promise<ApiSessionSearch> {
  const query = parseQuery(caller, input);
  const source = sources.sessionSearch;
  if (!source)
    throw new CoreApiError(
      "controller_unavailable",
      "Session search is unavailable",
      503,
    );
  const before = query.before ? Date.parse(query.before) : now;
  const since = query.since
    ? Date.parse(query.since)
    : now - SEARCH_DEFAULT_HOURS * 3_600_000;
  if (since > before)
    throw new CoreApiError("invalid_request", "since is after before", 400);
  const callers = callerSignal(caller, input.signal);
  const deadline = AbortSignal.timeout(PAGE_MS);
  const search: Search = {
    query,
    range: { since, before },
    signal: callers ? AbortSignal.any([callers, deadline]) : deadline,
    coverage: { searched: 0, candidates: 0, titleOnly: [], unread: [] },
  };
  // The caller's own transcript always holds the text: it just asked for it.
  const own = input.launch?.id;
  const answer = {
    since: new Date(since).toISOString(),
    before: new Date(before).toISOString(),
    coverage: search.coverage,
  };
  if (query.raw) {
    const files = (
      await source.files(
        query.provider && providerCatalogFamily(query.provider),
        since,
        search.signal,
      )
    ).filter((file) => !own || source.sessionIdOf(file) !== own);
    const page = await searchPage(
      files.map((file) => ({
        name: file.path,
        changedMs: file.modifiedMs,
        read: () => searchFile(source, file, search),
      })),
      search,
      callers,
    );
    return { ...page, ...answer };
  }
  const found = await candidateSessions(sources, caller, query, since, callers);
  const sessions = found.sessions.filter(({ id }) => id !== own);
  const page = await searchPage(
    sessions.map((session) => ({
      name: session.id,
      changedMs: Date.parse(session.updatedAt),
      read: () => searchSession(source, session, search),
    })),
    search,
    callers,
  );
  return { ...page, ...answer, catalog: found.catalog };
}
