import { randomUUID } from "node:crypto";
import {
  appendFile,
  mkdtemp,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UrlProjectId } from "@yep-anywhere/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readAntigravityLogWindow } from "../../src/sessions/antigravity-log-window.js";
import { AntigravitySessionReader } from "../../src/sessions/antigravity-reader.js";
import { AntigravitySummariesReader } from "../../src/sessions/antigravity-summaries.js";
import {
  ClaudeTranscriptCache,
  createClaudeTranscriptCache,
} from "../../src/sessions/claude-transcript-cache.js";
import { CodexSessionReader } from "../../src/sessions/codex-reader.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import { openCacheDatabase } from "../../src/storage/cache-sqlite.js";
import type { SessionSummary } from "../../src/supervisor/types.js";
import { writeAntigravityScaleConversation } from "../utils/antigravity-scale-log.js";
import { writeAntigravitySummaries } from "../utils/antigravity-store.js";
import {
  captureWarnings,
  expectWithout,
  skewableClock,
} from "../utils/warnings.js";

const projectId = "test-project" as UrlProjectId;
const timestamp = "2026-12-01T00:00:00.000Z";
const SECRET = "private prose";
const MIB = 1024 * 1024;

let dir: string;
beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "ya-full-read-")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe("Claude", () => {
  const transcript = (uuid: string, bytes: number) =>
    `${JSON.stringify({
      type: "user",
      uuid,
      parentUuid: null,
      timestamp,
      message: { content: SECRET.padEnd(bytes, "x") },
    })}\n`;

  it.each([
    ["index_disabled", 0],
    // The index is built, but the one row does not fit the window's budget.
    ["window_unavailable", MIB],
  ])("warns %s when a windowed read reads it all", async (reason, budget) => {
    const warnings = captureWarnings();
    const id = randomUUID();
    const content = transcript("u1", 3 * MIB);
    await writeFile(join(dir, `${id}.jsonl`), content);
    const reader = new ClaudeSessionReader({
      sessionDir: dir,
      transcriptCache: new ClaudeTranscriptCache({ maxSourceBytes: budget }),
    });
    const loaded = await reader.getSession(id, projectId, undefined, {
      tailCompactions: 2,
    });

    expect(loaded?.data.session).toMatchObject({ messages: [{ uuid: "u1" }] });
    expect(warnings.all()).toMatchObject([
      {
        event: "claude_full_read_fallback",
        sessionId: id,
        reason,
        fileSize: content.length,
      },
    ]);
    expectWithout(warnings.all(), dir, SECRET);

    // Asking for everything is not a fallback.
    warnings.clear();
    await reader.getSession(id, projectId);
    expect(warnings.all()).toEqual([]);
  });

  it("warns when a transcript it indexed changes under it, not on first sight", async () => {
    const warnings = captureWarnings();
    const path = join(dir, "session.jsonl");
    const cache = new ClaudeTranscriptCache();
    await writeFile(path, transcript("u1", 4 * MIB));
    await cache.loadIndexed(path);
    expect(warnings.all()).toEqual([]);

    await writeFile(path, transcript("u2", 3 * MIB));
    await cache.loadIndexed(path);
    // Longer again, but its old bytes are not a prefix of the new ones.
    await writeFile(path, transcript("u3", 4 * MIB));
    await cache.loadIndexed(path);

    expect(warnings.all()).toMatchObject([
      { event: "claude_full_read_fallback", reason: "source_truncated" },
      { event: "claude_full_read_fallback", reason: "append_unverified" },
    ]);
    expectWithout(warnings.all(), dir, SECRET);
  });

  /** A cache over the saved index, as each server start opens it. */
  async function withSavedIndex(
    run: (cache: ClaudeTranscriptCache) => Promise<void>,
  ) {
    const db = openCacheDatabase({ dataDir: join(dir, "profile") });
    const cache = createClaudeTranscriptCache(db);
    try {
      await run(cache);
    } finally {
      await cache.close();
      db.close();
    }
  }

  it.each<[string, (path: string) => Promise<void>]>([
    [
      "source_replaced",
      async (path) => {
        await writeFile(`${path}.new`, transcript("u2", 3 * MIB));
        await rename(`${path}.new`, path);
      },
    ],
    [
      "source_truncated",
      (path) => writeFile(path, transcript("u2", 2.5 * MIB)),
    ],
    ["source_rewritten", (path) => writeFile(path, transcript("u2", 3 * MIB))],
    ["append_unverified", (path) => writeFile(path, transcript("u2", 4 * MIB))],
  ])(
    "warns %s when a saved index is refused after a restart or eviction",
    async (reason, change) => {
      const warnings = captureWarnings();
      const path = join(dir, "session.jsonl");
      const original = transcript("u1", 3 * MIB);
      await writeFile(path, original);
      await withSavedIndex(async (cache) => {
        await cache.loadIndexed(path);
      });
      // The saved index serves an unchanged file, and one that only grew.
      await appendFile(path, transcript("tail", 10));
      await withSavedIndex(async (cache) => {
        await cache.loadIndexed(path);
      });
      expect(warnings.all()).toEqual([]);

      await writeFile(path, original);
      await withSavedIndex(async (cache) => {
        await cache.loadIndexed(path);
        cache.invalidate(path);
        warnings.clear();
        await change(path);
        await cache.loadIndexed(path);
      });
      const expected = { event: "claude_full_read_fallback", reason };
      expect(warnings.all()).toMatchObject([expected]);

      warnings.clear();
      await rm(path);
      await writeFile(path, original);
      await withSavedIndex(async (cache) => {
        await cache.loadIndexed(path);
      });
      warnings.clear();
      await change(path);
      await withSavedIndex(async (cache) => {
        await cache.loadIndexed(path);
      });
      expect(warnings.all()).toMatchObject([expected]);
      expectWithout(warnings.all(), dir, SECRET);
    },
  );

  it.each(["in memory", "saved"])(
    "warns once when the source of an index %s changes during a window",
    async (kind) => {
      const warnings = captureWarnings();
      const id = randomUUID();
      const path = join(dir, `${id}.jsonl`);
      await writeFile(path, transcript("u1", 4 * MIB));
      const read = async (cache: ClaudeTranscriptCache) => {
        const index = (await cache.loadIndexed(path))!.sourceIndex!;
        const window = index.window.bind(index);
        vi.spyOn(index, "window").mockImplementationOnce(async (...args) => {
          await writeFile(path, transcript("u2", 3 * MIB));
          return window(...args);
        });
        const loaded = await new ClaudeSessionReader({
          sessionDir: dir,
          transcriptCache: cache,
        }).getSession(id, projectId, undefined, { tailCompactions: 2 });
        expect(loaded?.projectedMessages).toMatchObject([{ uuid: "u2" }]);
      };
      if (kind === "saved") await withSavedIndex(read);
      else await read(new ClaudeTranscriptCache());
      expect(warnings.all()).toMatchObject([
        {
          event: "claude_full_read_fallback",
          sessionId: id,
          reason: "source_truncated",
        },
      ]);
    },
  );
});

describe("Codex", () => {
  const line = (type: string, payload: unknown) =>
    JSON.stringify({ type, timestamp, payload });
  async function rollout(bytes: number) {
    const id = randomUUID();
    const content = `${[
      line("session_meta", { id, cwd: dir, timestamp }),
      line("event_msg", {
        type: "agent_message",
        message: SECRET.padEnd(bytes, "x"),
      }),
      line("compacted", { message: "one" }),
    ].join("\n")}\n`;
    await writeFile(
      join(dir, `rollout-2026-12-01T00-00-00-${id}.jsonl`),
      content,
    );
    return { id, fileSize: content.length };
  }
  const hint = (id: string, updatedAt = new Date(0).toISOString()) =>
    ({ id, projectId, provider: "codex", updatedAt }) as SessionSummary;

  async function windowed(
    reason: string,
    options: (id: string) => object,
    after?: string,
  ) {
    const { id } = await rollout(4.5 * MIB);
    return { reason, id, options: options(id), after };
  }

  it("names why each windowed read replaced its window, once per physical read", async () => {
    const warnings = captureWarnings();
    const large = await rollout(4.5 * MIB);
    const small = await rollout(MIB);
    const whole = await rollout(4.5 * MIB);
    const cases = await Promise.all([
      windowed("missing_summary_hint", () => ({})),
      windowed("stale_summary_hint", (id) => ({
        summaryHint: hint(id, "2999-01-01T00:00:00.000Z"),
      })),
      windowed(
        "catch_up_window_unavailable",
        (id) => ({ summaryHint: hint(id) }),
        "unknown-cursor",
      ),
      windowed("page_window_unavailable", (id) => ({
        summaryHint: hint(id),
        beforeMessageId: "not-a-byte-cursor",
      })),
    ]);
    const reader = new CodexSessionReader({ sessionsDir: dir });
    const read = (id: string, options: object, after?: string) =>
      reader.getSession(id, projectId, after, {
        tailCompactions: 2,
        ...options,
      });

    // One boundary where two were asked for.
    await read(large.id, { summaryHint: hint(large.id) });
    expect(warnings.of("codex_full_read_fallback")).toMatchObject([
      {
        sessionId: large.id,
        reason: "tail_window_unavailable",
        fileSize: large.fileSize,
        tailCompactions: 2,
      },
    ]);
    // Served from the retained rollout: nothing was read.
    await read(large.id, { summaryHint: hint(large.id) });
    await read(large.id, {});
    expect(warnings.of("codex_full_read_fallback")).toHaveLength(1);

    for (const { reason, id, options, after } of cases) {
      warnings.clear();
      await reader.getSession(id, projectId, after, {
        tailCompactions: 2,
        ...options,
      });
      expect(warnings.of("codex_full_read_fallback")).toMatchObject([
        { sessionId: id, reason },
      ]);
    }

    // Small rollouts and full-history requests are complete reads by design.
    warnings.clear();
    await reader.getSession(small.id, projectId, undefined, {
      tailCompactions: 2,
    });
    await reader.getSession(whole.id, projectId);
    expect(warnings.of("codex_full_read_fallback")).toEqual([]);
  });

  it("keeps rollout and project paths out of its slow-read warning", async () => {
    const warnings = captureWarnings();
    const { id } = await rollout(4.5 * MIB);
    const reader = new CodexSessionReader({
      sessionsDir: dir,
      projectPath: dir,
      slowLogThresholdMs: 0,
    });
    await reader.getSession(id, projectId, undefined, { tailCompactions: 2 });
    expect(warnings.of("codex_entry_read")).toMatchObject([
      { sessionId: id, cacheStatus: "miss" },
    ]);
    expect(warnings.of("codex_full_read_fallback")).toHaveLength(1);
    expectWithout(warnings.all(), dir, SECRET);
  });
});

describe("Antigravity", () => {
  const ID = "c0ffee00-0000-4000-8000-000000000204";

  it("warns about a slow log read, and one that then fails", async () => {
    const store = join(dir, "antigravity-cli");
    await writeAntigravityScaleConversation({
      store,
      id: ID,
      cwd: dir,
      steps: 40,
      targetBytes: 40_000,
      checkpointEvery: 150,
      skipEvery: 170,
      interruptedGroupEvery: 90,
      interiorGapGroupEvery: 70,
      shortLog: false,
      summaries: false,
    });
    const warnings = captureWarnings();
    const clock = skewableClock();
    const read = (afterRead?: () => void) =>
      readAntigravityLogWindow({
        scope: join(store, "conversations"),
        conversationId: ID,
        ownerLive: false,
        request: { kind: "latest", compactions: 2 },
        ...(afterRead ? { afterRead } : {}),
      });
    expect(await read()).toMatchObject({ status: "known" });
    expect(warnings.all()).toEqual([]);

    await read(() => clock.advance(250));
    await expect(
      read(() => {
        clock.advance(250);
        throw new Error(`cannot read ${dir}`);
      }),
    ).rejects.toThrow(dir);
    const base = {
      event: "antigravity_log_read_slow",
      conversationId: ID,
      reason: "latest",
      fileSize: expect.any(Number),
    };
    expect(warnings.all()).toMatchObject([
      { ...base, status: "known", bytesRead: expect.any(Number) },
      { ...base, status: "failed", bytesRead: null },
    ]);
    expectWithout(warnings.all(), dir);
  });

  it("warns once while history reads are refused at capacity", async () => {
    const warnings = captureWarnings();
    const reader = new AntigravitySessionReader({
      projectPath: dir,
      sessionsDir: join(dir, "conversations"),
    });
    const reads = await Promise.allSettled(
      Array.from({ length: 11 }, (_, index) =>
        reader.getSession(`session-${index}`, projectId),
      ),
    );
    expect(reads.filter((read) => read.status === "rejected")).toHaveLength(3);
    expect(warnings.all()).toEqual([
      {
        event: "antigravity_read_capacity_rejected",
        pendingReads: 8,
        limit: 8,
        suppressed: 0,
      },
    ]);
    await reader.close();
  });

  it("warns when a bounded summary read leaves conversations out", async () => {
    const store = join(dir, "antigravity-cli");
    await writeAntigravitySummaries(
      store,
      ["1", "2", "3"].map((digit) => ({
        id: ID.replace(/^c/, digit),
        cwd: join(dir, "project"),
        title: SECRET,
      })),
    );
    const warnings = captureWarnings();
    const reader = new AntigravitySummariesReader(
      join(store, "conversation_summaries.db"),
    );
    expect((await reader.readAllRowsAsync(3)).complete).toBe(true);
    expect(warnings.of("antigravity_summaries_truncated")).toEqual([]);
    expect((await reader.readAllRowsAsync(2)).complete).toBe(false);
    expect(warnings.of("antigravity_summaries_truncated")).toEqual([
      {
        event: "antigravity_summaries_truncated",
        op: "catalog",
        rowsRead: 2,
        bound: "rows",
        limit: 2,
        suppressed: 0,
      },
    ]);

    // Names the bound that was hit, which is not always the caller's.
    warnings.clear();
    const seeds = Array.from({ length: 257 }, (_, index) => `seed-${index}`);
    expect(await reader.readRelationshipSnapshotAsync(seeds)).toMatchObject({
      truncated: true,
    });
    expect(warnings.all()).toMatchObject([
      { op: "relationships", rowsRead: 0, bound: "seeds", limit: 256 },
    ]);
    expectWithout(warnings.all(), dir, SECRET);
    await reader.close();
  });
});
