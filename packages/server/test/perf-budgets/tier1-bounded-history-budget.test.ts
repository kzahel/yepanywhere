/**
 * Tier-1 history reads cost what they answer, not what came before it
 * (topics/performance-contract.md). Each provider is driven over a history and
 * one ten times as long, with the same end, and the bytes read are compared.
 * The reads that may still take a whole transcript are listed after, by reason.
 */
import { randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as zlib from "node:zlib";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createProviderConversationSource } from "../../src/conversation/provider-conversation-source.js";
import { getClaudeResumeBlockerFromReader } from "../../src/routes/session-claude-resume-guard.js";
import { closeAntigravitySummaryReaders } from "../../src/sessions/antigravity-metadata.js";
import { AntigravitySessionReader } from "../../src/sessions/antigravity-reader.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import {
  ClaudeTranscriptCache,
  createClaudeTranscriptCache,
} from "../../src/sessions/claude-transcript-cache.js";
import { DurableClaudeSourceIndex } from "../../src/sessions/claude-durable-index.js";
import { CodexSessionReader } from "../../src/sessions/codex-reader.js";
import { normalizeSession } from "../../src/sessions/normalization.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import type {
  GetSessionOptions,
  ISessionReader,
} from "../../src/sessions/types.js";
import { openCacheDatabase } from "../../src/storage/cache-sqlite.js";
import { loadSqliteDriver } from "../../src/storage/sqlite.js";
import type { SessionSummary } from "../../src/supervisor/types.js";
import { isZstdJsonlSupported } from "../../src/utils/jsonl.js";
import { writeAntigravitySummaries } from "../utils/antigravity-store.js";
import { captureWarnings, expectWithout } from "../utils/warnings.js";
import { withFsCounters } from "./helpers/fs-counter.js";
import { createSqliteCounter } from "./helpers/sqlite-counter.js";

const KiB = 1024;
const MiB = 1024 * KiB;
const MAX_RATIO = 1.2;
/** Rows before the shared end; ten times as many in the long history. */
const SHORT = 640;
const LONG = 10 * SHORT;
const FILLER = "x".repeat(16 * KiB);
const ID = "c0ffee00-0000-4000-8000-000000000246";
const AT = "2026-12-24T08:00:00.000Z";

let dir: string;
let cleanup: Array<() => unknown> = [];
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "ya-tier1-history-")));
});
afterEach(async () => {
  for (const dispose of cleanup.reverse()) await dispose();
  cleanup = [];
  await closeAntigravitySummaryReaders();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

const jsonl = (rows: unknown[]) =>
  rows.map((row) => `${JSON.stringify(row)}\n`).join("");

/** What a provider's log looks like, and how to read it. */
interface Transcript {
  path: string;
  reader: ISessionReader;
  options: GetSessionOptions;
  /** One more reply of about `text.length` bytes. */
  reply(text: string): Promise<void>;
}

/** `history` rows, then two compactions with a few turns after each. */
function conversation<Row>(
  history: number,
  make: {
    turn(prompt: string, reply: string): Row[];
    compaction(): Row;
  },
): Row[] {
  const rows: Row[] = [];
  while (rows.length < history) rows.push(...make.turn("OLD", `OLD ${FILLER}`));
  for (let window = 0; window < 2; window++) {
    rows.push(make.compaction());
    for (let n = 0; n < 4; n++)
      rows.push(...make.turn(`P${window}${n}`, `R${window}${n} ${FILLER}`));
  }
  return rows;
}

let steps = 0;
const claudeRow = <Extra extends object>(
  type: string,
  parentUuid: string | null,
  extra: Extra,
) => ({
  type,
  uuid: `row-${++steps}`,
  parentUuid,
  timestamp: new Date(Date.UTC(2026, 11, 24) + steps * 1000).toISOString(),
  sessionId: ID,
  ...extra,
});
const claudeReply = (
  parent: string | null,
  text: string,
  extra: Record<string, unknown> = {},
) =>
  claudeRow("assistant", parent, {
    message: {
      role: "assistant",
      id: `msg-${steps}`,
      model: "claude-sonnet-4-6",
      content: [{ type: "text", text }],
    },
    ...extra,
  });
const claudeError = (parent: string) =>
  claudeReply(parent, "API Error: 529", {
    isApiErrorMessage: true,
    apiErrorStatus: 529,
  });

async function claude(history: number, sub = String(history)) {
  const sessions = join(dir, `claude-${sub}`);
  await mkdir(sessions);
  const path = join(sessions, `${ID}.jsonl`);
  let tip: string | null = null;
  const link = <R extends { uuid: string }>(row: R) => {
    tip = row.uuid;
    return row;
  };
  await writeFile(
    path,
    jsonl(
      conversation<object>(history, {
        turn: (prompt, reply) => [
          link(
            claudeRow("user", tip, {
              message: { role: "user", content: prompt },
            }),
          ),
          link(claudeReply(tip, reply)),
        ],
        compaction: () =>
          link(
            claudeRow("system", null, {
              subtype: "compact_boundary",
              logicalParentUuid: tip,
            }),
          ),
      }),
    ),
  );
  const database = openCacheDatabase({ dataDir: join(dir, `profile-${sub}`) });
  const sql = createSqliteCounter();
  sql.attach(database);
  let cache = createClaudeTranscriptCache(database);
  cleanup.push(async () => {
    await cache.close();
    sql.restoreAll();
    database.close();
  });
  /** A server start or an eviction: only the saved index is left. */
  const reopen = async () => {
    await cache.close();
    cache = createClaudeTranscriptCache(database);
    return new ClaudeSessionReader({
      sessionDir: sessions,
      transcriptCache: cache,
    });
  };
  // Build the index, the one deliberate whole read.
  await cache.loadIndexed(path);
  const append = async (...rows: Array<{ uuid: string }>) => {
    await appendFile(path, jsonl(rows));
    tip = rows.at(-1)!.uuid;
  };
  return {
    path,
    sessions,
    sql,
    database,
    reopen,
    append,
    tip: () => tip!,
    reader: await reopen(),
    options: { tailCompactions: 2 },
    reply: (text: string) => append(claudeReply(tip, text)),
  };
}

const codexRow = (type: string, payload: unknown) => ({
  type,
  timestamp: AT,
  payload,
});
const codexMeta = (id: string, extra: object = {}) =>
  codexRow("session_meta", { id, cwd: "/test", timestamp: AT, ...extra });
const codexReply = (text: string) =>
  codexRow("response_item", {
    type: "message",
    role: "assistant",
    content: [{ type: "output_text", text }],
  });
const codexHint = (updatedAt = new Date(0).toISOString()) =>
  ({
    id: ID,
    projectId: toUrlProjectId("/test"),
    provider: "codex",
    updatedAt,
  }) as SessionSummary;
const codexPath = (sessions: string, id = ID) =>
  join(sessions, `rollout-2026-12-24T08-00-00-${id}.jsonl`);

async function codex(history: number): Promise<Transcript> {
  const sessions = join(dir, `codex-${history}`);
  await mkdir(sessions);
  const path = codexPath(sessions);
  await writeFile(
    path,
    jsonl([
      codexMeta(ID),
      ...conversation<object>(history, {
        turn: (prompt, reply) => [
          codexRow("event_msg", { type: "user_message", message: prompt }),
          codexReply(reply),
        ],
        compaction: () => codexRow("compacted", { message: "summary" }),
      }),
    ]),
  );
  return {
    path,
    reader: new CodexSessionReader({ sessionsDir: sessions }),
    options: { tailCompactions: 2, summaryHint: codexHint() },
    reply: (text) => appendFile(path, jsonl([codexReply(text)])),
  };
}

async function antigravity(history: number) {
  const store = join(dir, `agy-${history}`, "antigravity-cli");
  const scope = join(store, "conversations");
  const logs = join(store, "brain", ID, ".system_generated", "logs");
  await mkdir(logs, { recursive: true });
  await writeAntigravitySummaries(store, [
    { id: ID, cwd: dir, title: "Budget" },
  ]);
  const steps = loadSqliteDriver()!.open(join(scope, `${ID}.db`));
  steps.exec(
    "CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB, metadata BLOB)",
  );
  steps.close();
  const path = join(logs, "transcript_full.jsonl");
  let step = 0;
  // In agy's key order, which the reader's record heads rely on.
  const record = (source: string, type: string, content: string) => ({
    step_index: step++,
    source,
    type,
    status: "DONE",
    created_at: AT,
    content,
  });
  await writeFile(
    path,
    jsonl(
      conversation<object>(history, {
        turn: (prompt, reply) => [
          record(
            "USER_EXPLICIT",
            "USER_INPUT",
            `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>`,
          ),
          record("MODEL", "PLANNER_RESPONSE", reply),
        ],
        compaction: () => record("SYSTEM", "CHECKPOINT", "summary"),
      }),
    ),
  );
  const reader = new AntigravitySessionReader({
    projectPath: dir,
    sessionsDir: scope,
  });
  cleanup.push(() => reader.close());
  return {
    path,
    scope,
    reader,
    options: { tailCompactions: 2 },
    reply: (text: string) =>
      appendFile(path, jsonl([record("MODEL", "PLANNER_RESPONSE", text)])),
  };
}

const projectId = toUrlProjectId("/test");
async function read(
  transcript: Pick<Transcript, "path" | "reader" | "options">,
  after?: string,
) {
  const { result, counts } = await withFsCounters(
    { root: transcript.path },
    () =>
      transcript.reader.getSession(ID, projectId, after, transcript.options),
  );
  if (!result) throw new Error("Expected a session");
  const { messages } = normalizeSession(result);
  return {
    bytesRead: counts.bytesRead,
    questions: result.summary.asyncQuestions?.questions,
    // Without the filler, so a failure prints the conversation.
    text: JSON.stringify(messages).replace(/(.)\1{99,}/g, "$1"),
    last: String(messages.at(-1)?.uuid ?? messages.at(-1)?.id),
    window: result.readWindow,
  };
}

/** The same work over ten times the history may read a fifth more, not ten. */
function expectFlat(name: string, [short, long]: number[]) {
  expect(short, name).toBeGreaterThan(0);
  expect(long! / short!, `${name}: ${short} then ${long}`).toBeLessThanOrEqual(
    MAX_RATIO,
  );
}

describe.each<[string, (history: number) => Promise<Transcript>]>([
  ["Claude", claude],
  ["Codex", codex],
  ["Antigravity", antigravity],
])("%s history reads", (_provider, make) => {
  it("open, catch up and show an excerpt for the same bytes over ten times the history", async () => {
    const open: number[] = [];
    const catchUp: number[] = [];
    const excerpt: number[] = [];
    for (const history of [SHORT, LONG]) {
      const transcript = await make(history);
      const { size } = await stat(transcript.path);
      expect(size).toBeGreaterThan((history / 2) * FILLER.length);

      const opened = await read(transcript);
      expect(opened.text).toContain("R00 ");
      expect(opened.text).toContain("R13 ");
      expect(opened.text).not.toContain("OLD");
      expect(opened.window).toMatchObject({ omittedPrefix: true });
      expect(opened.bytesRead).toBeLessThan(size / 2);
      open.push(opened.bytesRead);

      await transcript.reply(`APPENDED ${"y".repeat(KiB)}`);
      const caughtUp = await read(transcript, opened.last);
      expect(caughtUp.text).toContain("APPENDED");
      expect(caughtUp.text).not.toContain("OLD");
      expect(caughtUp.bytesRead).toBeLessThan(size / 2);
      catchUp.push(caughtUp.bytesRead);

      // As for a session nobody has open: nothing is held for it.
      const cold =
        transcript.reader instanceof ClaudeSessionReader
          ? new ClaudeSessionReader({
              sessionDir: join(transcript.path, ".."),
              transcriptCache: new ClaudeTranscriptCache(),
            })
          : transcript.reader;
      const hover = await withFsCounters({ root: transcript.path }, () =>
        cold.getLastAgentExcerpt!(ID),
      );
      expect(hover.result).toContain("APPENDED");
      excerpt.push(hover.counts.bytesRead);
    }
    expectFlat("open", open);
    expectFlat("catch-up", catchUp);
    expectFlat("excerpt", excerpt);
  });
});

it("an Antigravity v0 conversation window reads the same bytes over ten times the history", async () => {
  const open: number[] = [];
  const again: number[] = [];
  for (const history of [SHORT, LONG]) {
    const transcript = await antigravity(history);
    const row: SessionCatalogRow = {
      sessionId: ID,
      catalogFamily: "antigravity",
      storeKey: "test",
      projectId: toUrlProjectId(dir),
      projectPath: dir,
      projectIdentityKey: dir,
      updatedAt: AT,
      fidelity: "tail",
      sourceVersion: "1",
      location: { kind: "file", path: join(transcript.scope, `${ID}.db`) },
      nativeStorageScope: transcript.scope,
    };
    let changed: (() => void) | undefined;
    const source = createProviderConversationSource({
      readerFactory: () => transcript.reader,
      resolve: async () => row,
      getProcess: () => undefined,
      watch: (_row, invalidate) => {
        changed = invalidate;
        return () => {};
      },
    });
    const abort = new AbortController();
    const view = await source(ID, () => {}, abort.signal);
    try {
      const count = () =>
        withFsCounters({ root: transcript.path }, () =>
          view.read(abort.signal),
        );
      const first = await count();
      const shown = JSON.stringify(first.result.messages);
      expect(shown).toContain("R13 ");
      expect(shown).not.toContain("OLD");
      expect(first.result.sourceCoverage.earlierOutsideScope).toBe("yes");
      open.push(first.counts.bytesRead);

      await transcript.reply(`APPENDED ${"y".repeat(KiB)}`);
      changed?.();
      const next = await count();
      expect(JSON.stringify(next.result.messages)).toContain("APPENDED");
      again.push(next.counts.bytesRead);
    } finally {
      view.close();
      abort.abort();
    }
  }
  expectFlat("v0 open", open);
  expectFlat("v0 after an append", again);
});

describe("the Claude resume guard", () => {
  const check = async (
    transcript: Pick<Transcript, "path">,
    reader: ISessionReader,
  ) => {
    const complete = vi.spyOn(reader, "getSession");
    const { result, counts } = await withFsCounters(
      { root: transcript.path },
      () => getClaudeResumeBlockerFromReader(reader, ID, projectId),
    );
    return {
      blocker: result,
      bytesRead: counts.bytesRead,
      complete: complete.mock.calls.length > 0,
    };
  };

  it("finds the last good reply behind an error tail for the same bytes and rows over ten times the history", async () => {
    const bytes: number[] = [];
    const rows: number[] = [];
    for (const history of [SHORT, LONG]) {
      const transcript = await claude(history);
      const good = transcript.tip();
      const first = claudeError(good);
      const second = claudeError(first.uuid);
      await transcript.append(first, second);
      const reader = await transcript.reopen();
      transcript.sql.reset();
      const { blocker, bytesRead, complete } = await check(transcript, reader);
      expect(blocker).toMatchObject({
        messageId: second.message.id,
        resumeAtMessageId: good,
      });
      expect(complete).toBe(false);
      expect(bytesRead).toBeLessThan(256 * KiB);
      bytes.push(bytesRead);
      rows.push(transcript.sql.snapshot().rowsReturned);
    }
    expectFlat("guard bytes", bytes);
    expectFlat("guard rows", rows);
  });

  it("reads no transcript again when a row's named parent arrives late", async () => {
    const transcript = await claude(SHORT);
    const good = transcript.tip();
    // Newest leaf, on a parent that has not been written yet.
    const early = claudeError("late");
    await transcript.append(early);
    const reader = await transcript.reopen();
    await reader.getSession(ID, projectId, undefined, transcript.options);
    await transcript.append({
      ...claudeRow("user", good, { message: { role: "user", content: "P" } }),
      uuid: "late",
      timestamp: early.timestamp,
    } as { uuid: string });
    const { blocker, bytesRead, complete } = await check(transcript, reader);
    expect(blocker?.resumeAtMessageId).toBe(good);
    expect(complete).toBe(false);
    expect(bytesRead).toBeLessThan(256 * KiB);
  });

  type SavedClaude = Awaited<ReturnType<typeof claude>>;
  /** Mid-walk: the index is asked about a progress parent the walk met. */
  const duringWalk = (act: () => void) => {
    const ask = DurableClaudeSourceIndex.prototype.isOnCurrentBranch;
    vi.spyOn(
      DurableClaudeSourceIndex.prototype,
      "isOnCurrentBranch",
    ).mockImplementationOnce(function (this: DurableClaudeSourceIndex, uuid) {
      act();
      return ask.call(this, uuid);
    });
  };
  const bridged = (good: string) => {
    const progress = claudeRow("progress", good, {});
    return [progress, claudeError(progress.uuid)];
  };

  it.each<
    [
      reason: string,
      name: string,
      given: {
        tail?: (good: string) => Array<{ uuid: string }>;
        index?: false;
        prepare?: (transcript: SavedClaude) => void;
        /** Resume point expected; the last good row unless given. */
        answer?: null;
        warning?: object;
      },
    ]
  >([
    [
      "tail_budget",
      "the error tail runs past the bounded read",
      {
        tail: (good) => {
          const rows = [claudeError(good) as { uuid: string }];
          for (let n = 0; n < 5; n++)
            rows.push(
              claudeRow("attachment", rows.at(-1)!.uuid, {
                attachment: "z".repeat(MiB),
              }),
            );
          rows.push(claudeError(rows.at(-1)!.uuid));
          return rows;
        },
      },
    ],
    [
      // Whether an older row is that parent decides where the branch goes.
      "parent_unproven",
      "a compaction names a parent the bounded read does not meet",
      {
        tail: () => {
          const boundary = claudeRow("system", null, {
            subtype: "compact_boundary",
            logicalParentUuid: "never-written",
          });
          return [boundary, claudeError(boundary.uuid)];
        },
      },
    ],
    [
      "index_unavailable",
      "there is no index to name the tip",
      { index: false },
    ],
    [
      "tip_uncertified",
      "an older writer saved the index",
      {
        prepare: ({ database }) => {
          const age = database.prepare(
            "UPDATE claude_transcript_sources SET header=json_set(header,'$.writerVersion',1)",
          );
          expect(age.run().changes).toBe(1);
          age.finalize();
        },
      },
    ],
    [
      "tip_uncertified",
      "a row's UUID is not a string",
      {
        tail: (good) => [
          {
            ...claudeRow("attachment", null, {}),
            uuid: 42,
            timestamp: "2026-01-01T00:00:00.000Z",
          } as unknown as { uuid: string },
          claudeError(good),
        ],
      },
    ],
    [
      // The rewritten file no longer ends in an error.
      "source_changed",
      "the file is rewritten during the walk",
      {
        tail: bridged,
        prepare: ({ path }) => {
          const rows = readFileSync(path, "utf8").trimEnd().split("\n");
          duringWalk(() =>
            writeFileSync(path, `${rows.slice(0, -2).join("\n")}\n`),
          );
        },
        answer: null,
      },
    ],
    [
      "error",
      "the saved index cannot be read",
      {
        tail: bridged,
        prepare: ({ path }) =>
          duringWalk(() => {
            throw Object.assign(new Error(`cannot read ${path}`), {
              code: "ERR_SQLITE_ERROR",
            });
          }),
        warning: { errorCode: "ERR_SQLITE_ERROR", errorName: "Error" },
      },
    ],
  ])("takes one complete read for %s: %s", async (reason, _name, given) => {
    const { tail = (good: string) => [claudeError(good)] } = given;
    const transcript = await claude(SHORT);
    const good = transcript.tip();
    await transcript.append(...tail(good));
    // The saved index already covers the tail; only the guard is counted.
    await read(transcript);
    const reader =
      given.index === false
        ? new ClaudeSessionReader({
            sessionDir: transcript.sessions,
            transcriptCache: new ClaudeTranscriptCache({ maxSourceBytes: 0 }),
          })
        : await transcript.reopen();
    given.prepare?.(transcript);
    const warnings = captureWarnings();
    const { blocker, bytesRead, complete } = await check(transcript, reader);
    const { size } = await stat(transcript.path);

    if (given.answer === null) expect(blocker).toBeNull();
    else expect(blocker?.resumeAtMessageId).toBe(good);
    expect(complete).toBe(true);
    expect(bytesRead).toBeGreaterThanOrEqual(size);
    // The bounded attempt, then the file once.
    expect(bytesRead).toBeLessThan(size + 4 * MiB + 256 * KiB);
    expect(warnings.all()).toEqual([
      {
        event: "claude_full_read_fallback",
        consumer: "resume_guard",
        sessionId: ID,
        reason,
        ...given.warning,
        fileSize: size,
        durationMs: expect.any(Number),
      },
    ]);
    expectWithout(warnings.all(), dir, "API Error");
  });
});

// Every read below is whole on purpose, and named. A new one belongs in
// topics/provider-history-facts.md before it belongs here. Changed Claude
// sources and window refusals are in sessions/full-read-warnings.test.ts.
describe("permitted whole reads", () => {
  it("Claude reads an unseen transcript once, to index it", async () => {
    const { path, sessions, database, reply } = await claude(SHORT);
    // Change the file version so the fixture's initial index build cannot
    // provide a warm question preview for the measured cold read.
    await reply("[YA-ASK mode=async]\nQ: Proceed?\n[/YA-ASK]");
    const clear = database.prepare("DELETE FROM claude_transcript_sources");
    clear.run();
    clear.finalize();
    const cache = createClaudeTranscriptCache(database);
    const reader = new ClaudeSessionReader({
      sessionDir: sessions,
      transcriptCache: cache,
    });
    const { size } = await stat(path);
    const options = { tailCompactions: 2 };
    const first = await read({ path, reader, options });
    expect(first.questions).toMatchObject([{ title: "Proceed?" }]);
    expect(first.bytesRead).toBeGreaterThanOrEqual(size);
    expect(first.bytesRead).toBeLessThan(1.2 * size);
    const second = await read({ path, reader, options });
    expect(second.bytesRead).toBeLessThan(size / 10);
  });

  /** A rollout over the small-rollout size, with `boundaries` near its end. */
  async function rollout(options: { boundaries: number; bytes?: number }) {
    const sessions = join(dir, "codex-whole");
    await mkdir(sessions);
    const path = codexPath(sessions);
    const rows: object[] = [codexMeta(ID)];
    for (let n = 0; n < (options.bytes ?? 5 * MiB) / FILLER.length; n++)
      rows.push(codexReply(`OLD ${FILLER}`));
    for (let n = 0; n < options.boundaries; n++)
      rows.push(codexRow("compacted", { message: "summary" }), codexReply("R"));
    await writeFile(path, jsonl(rows));
    return { sessions, path, rows };
  }
  type WholeRollout = Awaited<ReturnType<typeof rollout>>;

  it.each<
    [
      string,
      {
        boundaries: number;
        options?: object;
        after?: string;
        prepare?: (made: WholeRollout) => Promise<void>;
      },
    ]
  >([
    [
      "missing_summary_hint",
      { boundaries: 2, options: { summaryHint: undefined } },
    ],
    [
      "stale_summary_hint",
      {
        boundaries: 2,
        options: { summaryHint: codexHint("2999-01-01T00:00:00.000Z") },
      },
    ],
    ["tail_window_unavailable", { boundaries: 1 }],
    ["catch_up_window_unavailable", { boundaries: 2, after: "unknown-cursor" }],
    [
      "page_window_unavailable",
      { boundaries: 2, options: { beforeMessageId: "not-a-cursor" } },
    ],
    [
      "reference_backed",
      {
        boundaries: 2,
        prepare: async ({ sessions, path, rows }) => {
          const parent = "c0ffee00-0000-4000-8000-000000000247";
          const inherited = jsonl(
            [
              codexMeta(parent, { history_mode: "paginated" }),
              codexReply("INHERITED"),
            ].map((row, ordinal) => ({ ...row, ordinal })),
          );
          await writeFile(codexPath(sessions, parent), inherited);
          const meta = codexMeta(ID, {
            history_mode: "paginated",
            forked_from_id: parent,
            history_base: {
              thread_id: parent,
              end_ordinal_exclusive: 2,
              end_byte_offset: Buffer.byteLength(inherited),
            },
          });
          await writeFile(
            path,
            jsonl(
              [meta, ...rows.slice(1)].map((row, n) => ({
                ...row,
                ordinal: n + 2,
              })),
            ),
          );
        },
      },
    ],
  ])("Codex names %s", async (reason, given) => {
    const made = await rollout(given);
    await given.prepare?.(made);
    const warnings = captureWarnings();
    const { size } = await stat(made.path);
    const loaded = await read(
      {
        path: made.path,
        reader: new CodexSessionReader({ sessionsDir: made.sessions }),
        options: {
          tailCompactions: 2,
          summaryHint: codexHint(),
          ...given.options,
        },
      },
      given.after,
    );
    expect(loaded.text).toContain("OLD");
    expect(loaded.window).toBeUndefined();
    expect(warnings.of("codex_full_read_fallback")).toMatchObject([{ reason }]);
    expect(loaded.bytesRead).toBeGreaterThanOrEqual(size);
    // At most a scan for boundaries, then the file.
    expect(loaded.bytesRead).toBeLessThan(2.2 * size);
  });

  const zstd = (
    zlib as typeof zlib & { zstdCompressSync?: (bytes: Buffer) => Buffer }
  ).zstdCompressSync;
  it.skipIf(!zstd || !isZstdJsonlSupported())(
    "Codex names compressed",
    async () => {
      const { sessions, path, rows } = await rollout({ boundaries: 2 });
      await rm(path);
      // Incompressible, so the file itself is over the small-rollout size.
      rows.push(
        codexReply(`NOISE ${randomBytes(4.5 * MiB).toString("base64")}`),
      );
      await writeFile(`${path}.zst`, zstd!(Buffer.from(jsonl(rows))));
      const warnings = captureWarnings();
      const { size } = await stat(`${path}.zst`);
      const loaded = await read({
        path: `${path}.zst`,
        reader: new CodexSessionReader({ sessionsDir: sessions }),
        options: { tailCompactions: 2, summaryHint: codexHint() },
      });
      expect(loaded.text).toContain("OLD");
      expect(loaded.window).toBeUndefined();
      expect(warnings.of("codex_full_read_fallback")).toMatchObject([
        { reason: "compressed" },
      ]);
      expect(loaded.bytesRead).toBeGreaterThanOrEqual(size);
    },
  );

  it("Codex reads a rollout of at most 4 MiB whole, quietly, and a larger one by its tail", async () => {
    const small = await rollout({ boundaries: 2, bytes: 3 * MiB });
    const warnings = captureWarnings();
    const options = { tailCompactions: 2, summaryHint: codexHint() };
    const open = () =>
      read({
        path: small.path,
        reader: new CodexSessionReader({ sessionsDir: small.sessions }),
        options,
      });
    const { size } = await stat(small.path);
    expect(size).toBeLessThanOrEqual(4 * MiB);
    const whole = await open();
    expect(whole.window).toBeUndefined();
    expect(whole.bytesRead).toBeGreaterThanOrEqual(size);
    expect(whole.bytesRead).toBeLessThan(1.2 * size);
    expect(warnings.all()).toEqual([]);

    const [meta, ...rest] = small.rows;
    const more = Array.from({ length: 200 }, () => codexReply(`OLD ${FILLER}`));
    await writeFile(small.path, jsonl([meta, ...more, ...rest]));
    expect((await stat(small.path)).size).toBeGreaterThan(4 * MiB);
    const tail = await open();
    expect(tail.window).toMatchObject({ kind: "compact-tail" });
    expect(tail.bytesRead).toBeLessThan(2 * MiB);
  });

  it("Codex launch settings read past the tail only for a final turn longer than it", async () => {
    const sessions = join(dir, "codex-launch");
    await mkdir(sessions);
    const path = codexPath(sessions);
    const context = codexRow("turn_context", {
      cwd: "/test",
      model: "gpt-latest",
      effort: "high",
      approval_policy: "never",
      sandbox_policy: { type: "danger-full-access" },
    });
    const filler = (bytes: number) =>
      Array.from({ length: bytes / FILLER.length }, () => codexReply(FILLER));
    const recover = async (finalTurnBytes: number) => {
      await writeFile(
        path,
        jsonl([
          codexMeta(ID),
          ...filler(5 * MiB),
          context,
          ...filler(finalTurnBytes),
        ]),
      );
      const { result, counts } = await withFsCounters({ root: path }, () =>
        new CodexSessionReader({
          sessionsDir: sessions,
        }).getRecoveredLaunchSettings(ID),
      );
      // A missing answer would launch with default permissions instead.
      expect(result).toMatchObject({
        permissionMode: "bypassPermissions",
        requestedModel: "gpt-latest",
      });
      return { bytesRead: counts.bytesRead, size: (await stat(path)).size };
    };
    expect((await recover(MiB)).bytesRead).toBeLessThan(4 * MiB);
    const oversized = await recover(5 * MiB);
    expect(oversized.bytesRead).toBeGreaterThanOrEqual(oversized.size);
    expect(oversized.bytesRead).toBeLessThan(oversized.size + 5 * MiB);
  });

  it("Antigravity reads the whole log only for a request for full history", async () => {
    const transcript = await antigravity(SHORT);
    const { size } = await stat(transcript.path);
    const whole = await read({ ...transcript, options: {} });
    expect(whole.text).toContain("OLD");
    expect(whole.bytesRead).toBeGreaterThanOrEqual(size);
  });
});
