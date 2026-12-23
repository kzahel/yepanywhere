import { gzipSync } from "node:zlib";
import type { CDPSession, Page } from "@playwright/test";
import type { CorpusSession } from "../../server/test/utils/trimmed-session-corpus.js";
import { parseServerTiming } from "../../../scripts/perf-repro/active-session-metrics.mjs";
import type {} from "./trimmed-detail-probe";

/** What the client asks for when a session opens, and for each older page. */
const WINDOW = "tailCompactions=2&tailTurns=20";
const OLDER = "tailCompactions=2";
const VIEW = "&view=conversation";
/** The client's hydration batch size (sessionDetail/messageHydration.ts). */
const BATCH = 500;
const HEADERS = {
  "X-Yep-Anywhere": "true",
  "Content-Type": "application/json",
};

export type Mode = "full" | "trimmed";
interface Row {
  id?: string;
  uuid?: string;
  type?: string;
  _bodyTrimmed?: true;
}
interface Detail {
  view?: string;
  messages: Row[];
  pagination?: { hasOlderMessages: boolean; truncatedBeforeMessageId?: string };
}
interface Reply {
  text: string;
  wallMs: number;
  phases: Record<string, number>;
}

/** Everything one session's repeated requests need, learned once. */
export interface SessionFacts {
  session: CorpusSession;
  bodies: Record<Mode, string>;
  /** Trimmed messages of the newest turn, and of the oldest reachable page. */
  newestTurn: string[];
  newestTurnMessages: number;
  oldestPage: string[];
  pages: number;
  loadedMessages: number;
  windowMessages: number;
  /** Blocks a trimmed load marks, to show that the comparison met them. */
  thoughtsCut: number;
  outputsTrimmed: number;
  problems: string[];
}

const idOf = (row: Row) => String(row.uuid ?? row.id);
const trimmedIds = (rows: readonly Row[]) =>
  rows.filter((row) => row._bodyTrimmed).map(idOf);

export function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2
    ? sorted[middle]!
    : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

export class DetailApi {
  constructor(
    readonly baseUrl: string,
    private readonly projectId: string,
  ) {}

  private url(session: CorpusSession) {
    return `${this.baseUrl}/api/projects/${this.projectId}/sessions/${session.id}`;
  }
  private async send(url: string, body?: object): Promise<Reply> {
    const start = performance.now();
    const response = await fetch(url, {
      headers: HEADERS,
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    const text = await response.text();
    const wallMs = performance.now() - start;
    if (!response.ok)
      throw new Error(`HTTP ${response.status} for ${url}: ${text}`);
    return {
      text,
      wallMs,
      phases: parseServerTiming(response.headers.get("Server-Timing") ?? ""),
    };
  }
  window(session: CorpusSession, mode: Mode) {
    return this.send(
      `${this.url(session)}?${WINDOW}${mode === "trimmed" ? VIEW : ""}`,
    );
  }
  async pages(session: CorpusSession, mode: Mode): Promise<string[]> {
    const texts = [(await this.window(session, mode)).text];
    for (;;) {
      const { pagination } = JSON.parse(texts[0]!) as Detail;
      if (!pagination?.hasOlderMessages) return texts;
      const cursor = encodeURIComponent(pagination.truncatedBeforeMessageId!);
      const older = await this.send(
        `${this.url(session)}?${OLDER}&beforeMessageId=${cursor}${mode === "trimmed" ? VIEW : ""}`,
      );
      // Oldest first, so that the pages concatenate to the loaded transcript.
      texts.unshift(older.text);
    }
  }
  /** Hydrate as the client does, one batch after another. */
  async hydrate(session: CorpusSession, ids: readonly string[]) {
    const texts: string[] = [];
    let wallMs = 0;
    for (let at = 0; at < ids.length; at += BATCH) {
      const reply = await this.send(`${this.url(session)}/messages/hydrate`, {
        messageIds: ids.slice(at, at + BATCH),
      });
      texts.push(reply.text);
      wallMs += reply.wallMs;
    }
    return { texts, wallMs };
  }
}

/** Load a whole session both ways and check that they agree. */
export async function checkSession(
  api: DetailApi,
  page: Page,
  session: CorpusSession,
): Promise<SessionFacts> {
  // The first read of a session may lack facts that later ones remember.
  await api.window(session, "full");
  const full = await api.pages(session, "full");
  const trimmed = await api.pages(session, "trimmed");
  const problems: string[] = [];
  const parsed = { full, trimmed };
  const [fullPages, trimmedPages] = [parsed.full, parsed.trimmed].map((texts) =>
    texts.map((text) => JSON.parse(text) as Detail),
  ) as [Detail[], Detail[]];
  if (
    full.some((text) =>
      /"(?:_bodyTrimmed|_trimmedOutput|_thinkingCut)"/.test(text),
    )
  )
    problems.push("a complete response carries trim markers");
  if (trimmedPages.some(({ view }) => view !== "conversation"))
    problems.push("a trimmed response does not say so");
  if (
    JSON.stringify(trimmedPages.map(({ messages }) => messages.map(idOf))) !==
    JSON.stringify(fullPages.map(({ messages }) => messages.map(idOf)))
  )
    problems.push("trimmed pages hold other messages than complete ones");

  const { provider } = session;
  const views = (from: string[], to: string[]) =>
    page.evaluate(
      ([a, b, name]) => window.trimmedDetailProbe.compareViews(a, b, name),
      [from, to, provider] as const,
    );
  const first = await views(full.slice(-1), trimmed.slice(-1));
  if (first) problems.push(`first window view: ${first}`);
  if (full.length > 1) {
    const whole = await views(full, trimmed);
    if (whole) problems.push(`whole history view: ${whole}`);
  }

  const ids = trimmedPages.flatMap(({ messages }) => trimmedIds(messages));
  if (ids.length === 0) problems.push("nothing was trimmed");
  const hydrated = (await api.hydrate(session, ids)).texts;
  const missing = hydrated.flatMap(
    (text) => (JSON.parse(text) as { missingIds: string[] }).missingIds,
  );
  if (missing.length)
    problems.push(`hydration lost ${missing.length} messages`);
  const filled = await page.evaluate(
    ([a, b, c, name]) =>
      window.trimmedDetailProbe.compareHydrated(a, b, c, name),
    [full, trimmed, hydrated, provider] as const,
  );
  if (filled.messages) problems.push(`hydrated message: ${filled.messages}`);
  if (filled.transcript)
    problems.push(`hydrated transcript: ${filled.transcript}`);

  const count = (marker: string) => trimmed.join().split(marker).length - 1;
  const newest = trimmedPages.at(-1)!.messages;
  const lastTurn = newest.slice(
    Math.max(0, newest.map(isPrompt).lastIndexOf(true)),
  );
  return {
    session,
    bodies: { full: full.at(-1)!, trimmed: trimmed.at(-1)! },
    newestTurn: trimmedIds(lastTurn),
    newestTurnMessages: lastTurn.length,
    oldestPage: trimmedIds(trimmedPages[0]!.messages).slice(0, BATCH),
    pages: trimmedPages.length,
    loadedMessages: trimmedPages.flatMap(({ messages }) => messages).length,
    windowMessages: newest.length,
    thoughtsCut: count('"_thinkingCut":true'),
    outputsTrimmed: count('"_trimmedOutput":'),
    problems,
  };
}

/** Every corpus prompt opens with its turn's number. */
function isPrompt(row: Row): boolean {
  return row.type === "user" && /"Turn \d+: /.test(JSON.stringify(row));
}

export interface ServerSample {
  mode: Mode;
  cold: boolean;
  wallMs: number;
  phases: Record<string, number>;
}

/**
 * One process lifetime: open each session in one mode, first cold and then
 * `warm` times. The next lifetime uses the other mode, so neither ever warms
 * a cache for the other. The on-disk indexes persist, as across a restart.
 */
export async function sampleServer(
  api: DetailApi,
  facts: readonly SessionFacts[],
  round: number,
  warm: number,
) {
  const samples = new Map<string, ServerSample[]>();
  const hydration = new Map<string, { newest: number[]; oldest: number[] }>();
  // Start elsewhere each time: early requests also pay for compilation.
  const start = (round * 5) % facts.length;
  for (const [offset, fact] of [
    ...facts.slice(start),
    ...facts.slice(0, start),
  ].entries()) {
    const { session } = fact;
    const index = (start + offset) % facts.length;
    const mode: Mode = (index + round) % 2 ? "trimmed" : "full";
    const taken: ServerSample[] = [];
    for (let n = 0; n <= warm; n += 1) {
      const { wallMs, phases } = await api.window(session, mode);
      taken.push({ mode, cold: n === 0, wallMs, phases });
    }
    samples.set(session.id, taken);
    if (mode === "trimmed") {
      const run = async (ids: string[]) => [
        (await api.hydrate(session, ids)).wallMs,
      ];
      hydration.set(session.id, {
        newest: await run(fact.newestTurn),
        oldest: fact.pages > 1 ? await run(fact.oldestPage) : [],
      });
    }
  }
  return { samples, hydration };
}

export function byteCounts(text: string) {
  return { raw: Buffer.byteLength(text), gzip: gzipSync(text).length };
}

/** Client CPU and heap for one response, in the browser's own engine. */
export async function sampleClient(
  page: Page,
  cdp: CDPSession,
  text: string,
  provider: string,
  repetitions: number,
) {
  const heap = async () => {
    await cdp.send("HeapProfiler.collectGarbage");
    return (await cdp.send("Runtime.getHeapUsage")).usedSize;
  };
  const times = [];
  // The first pass is compilation of the code under test, so leave it out.
  for (let n = 0; n <= repetitions; n += 1) {
    const time = await page.evaluate(
      ([body, name]) => window.trimmedDetailProbe.time(body, name),
      [text, provider] as const,
    );
    if (n > 0) times.push(time);
  }
  const hold = async (body: string | null, name = "") => {
    await page.evaluate(
      ([body, name]) => window.trimmedDetailProbe.hold(body, name),
      [body, name] as const,
    );
    return heap();
  };
  const empty = await hold(null);
  const messageHeap = (await hold(text)) - empty;
  const compiledHeap = (await hold(text, provider)) - empty;
  await hold(null);
  return {
    parseMs: median(times.map(({ parseMs }) => parseMs)),
    compileMs: median(times.map(({ compileMs }) => compileMs)),
    projectMs: median(times.map(({ projectMs }) => projectMs)),
    messageHeap,
    compiledHeap,
  };
}
