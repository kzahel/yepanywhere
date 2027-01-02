import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AntigravityBackground } from "../../src/sdk/providers/antigravity-background.js";
import { AntigravitySubagentTracker } from "../../src/sdk/providers/antigravity-subagent-tracker.js";
import { AntigravitySessionCatalogAdapter } from "../../src/sessions/catalog-adapters/antigravity-catalog-adapter.js";
import { createCollectionCatalogAdapters } from "../../src/sessions/catalog-adapters/collection-catalog-adapters.js";
import {
  closeAntigravitySummaryReaders,
  readAntigravityMetadata,
} from "../../src/sessions/antigravity-metadata.js";
import { AntigravitySessionReader } from "../../src/sessions/antigravity-reader.js";
import {
  AntigravitySummariesReader,
  antigravitySummariesVersion,
  antigravitySessionWatcherSpec,
  parseAntigravitySummaryTime,
  parseAntigravityWorkspaceUri,
} from "../../src/sessions/antigravity-summaries.js";
import { ChildActivityOverlay } from "../../src/sessions/child-source-activity.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import {
  getProviderSqliteWorker,
  ProviderSqliteWorkerHost,
} from "../../src/storage/provider-sqlite-worker-host.js";
import { loadSqliteDriver } from "../../src/storage/sqlite.js";
import { EventBus } from "../../src/watcher/EventBus.js";
import { FileWatcher } from "../../src/watcher/FileWatcher.js";

vi.mock("node:fs/promises", async (original) => {
  const files = await original<typeof import("node:fs/promises")>();
  return { ...files, stat: vi.fn(files.stat) };
});

const PARENT_ID = "11111111-1111-4111-8111-111111111111";
const CHILD_ID = "22222222-2222-4222-8222-222222222222";
const GRANDCHILD_ID = "33333333-3333-4333-8333-333333333333";
const FOURTH_ID = "44444444-4444-4444-8444-444444444444";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.unstubAllEnvs();
});

async function createSummariesFixture(options: { oldSchema?: boolean } = {}) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "ya-agy-summaries-")),
  );
  const project = join(root, "project");
  const cliDir = join(root, "antigravity-cli");
  const conversationsDir = join(cliDir, "conversations");
  const dbPath = join(cliDir, "conversation_summaries.db");
  await mkdir(project, { recursive: true });
  await mkdir(conversationsDir, { recursive: true });

  const db = loadSqliteDriver()!.open(dbPath);
  if (options.oldSchema) {
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL
      );
    `);
  } else {
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        workspace_uris TEXT NOT NULL,
        agent_name TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT '',
        nesting_depth INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT '',
        not_fully_idle NUMERIC NOT NULL DEFAULT 0,
        killed NUMERIC NOT NULL DEFAULT 0,
        last_modified_time DATETIME NOT NULL DEFAULT '0001-01-01 00:00:00+00:00'
      );
    `);
  }
  const projectUri = JSON.stringify([pathToFileURL(project).href]);
  const reader = new AntigravitySummariesReader(dbPath);
  cleanup.push(async () => {
    await reader.close();
    await closeAntigravitySummaryReaders(dbPath);
    db.close();
    await rm(root, { recursive: true, force: true });
  });
  const snapshot = async (
    ...args: Parameters<typeof reader.readRelationshipSnapshotAsync>
  ) => {
    const result = await reader.readRelationshipSnapshotAsync(...args);
    if (!result) throw new Error("Unexpected scope mismatch");
    return result;
  };
  return {
    snapshot,
    root,
    project,
    projectUri,
    cliDir,
    conversationsDir,
    dbPath,
    db,
    reader,
  };
}

describe("Antigravity tracker reconciliation", () => {
  async function trackingFixture() {
    const f = await createSummariesFixture();
    f.db.exec(`
      INSERT INTO conversation_summaries
        (conversation_id, workspace_uris, parent_conversation_id, status, last_modified_time)
      VALUES
        ('${PARENT_ID}', '[]', '', 'CASCADE_RUN_STATUS_IDLE', '2099-01-01 00:00:00+00:00'),
        ('${CHILD_ID}', '[]', '${PARENT_ID}', 'CASCADE_RUN_STATUS_RUNNING', '');
    `);
    const background = new AntigravityBackground();
    background.trackRoot();
    background.observe({ sessionUpdate: "agent_message_chunk" }, false);
    const notifications: boolean[] = [];
    const tracker = new AntigravitySubagentTracker({
      sessionId: PARENT_ID,
      storageScope: f.conversationsDir,
      signal: new AbortController().signal,
      background,
      isInTurn: () => false,
      publish: () => {},
      onProviderRetentionChange: () =>
        notifications.push(background.hasUnsettledRoot()),
    });
    cleanup.push(async () => tracker.close());
    return { tracker, background, notifications };
  }

  it("publishes silent discovery and preserves root settlement across a mid-query launch", async () => {
    const { tracker, background, notifications } = await trackingFixture();
    const statuses = vi.spyOn(background, "reconcileSubagents");
    const activeIds = background.activeSubagentIds.bind(background);
    vi.spyOn(background, "activeSubagentIds").mockImplementationOnce(() => {
      // Run between submitting the status query and receiving its answer.
      queueMicrotask(() => {
        background.trackSubagent(FOURTH_ID, "New launch", undefined, false);
        void tracker.reconcile({ inTurn: false, root: false });
      });
      return activeIds();
    });
    await tracker.reconcile({ silent: true, root: true });
    expect(background.activeSubagentIds()).toEqual([CHILD_ID, FOURTH_ID]);
    // Discovery must notify while the root is still pending, then the retry settles it.
    expect(notifications).toEqual([true, false]);
    // The passive update requested a non-silent retry.
    expect(statuses).toHaveBeenCalledWith(
      expect.any(Map),
      expect.objectContaining({ notify: true }),
    );
  });

  it("coalesces silent root polls behind a child-only refresh", async () => {
    const { tracker, background, notifications } = await trackingFixture();
    const passes = vi.spyOn(background, "hasActiveSubagents");
    const first = tracker.reconcile({ root: false });
    for (let i = 0; i < 5; i++)
      void tracker.reconcile({ silent: true, root: true });
    await first;
    expect(background.hasUnsettledRoot()).toBe(false);
    expect(notifications).toEqual([false]);
    expect(passes).toHaveBeenCalledTimes(2);
  });

  it("discards queued root checks after a failed refresh or close", async () => {
    const { tracker, background, notifications } = await trackingFixture();
    vi.spyOn(background, "hasActiveSubagents").mockImplementationOnce(() => {
      throw new Error("interrupted refresh");
    });
    const failed = tracker.reconcile();
    void tracker.reconcile({ root: true });
    await expect(failed).rejects.toThrow("interrupted refresh");
    await tracker.reconcile();
    expect(background.hasUnsettledRoot()).toBe(true);
    const pending = tracker.reconcile();
    void tracker.reconcile({ root: true });
    tracker.close();
    await pending;
    expect(notifications).toEqual([]);
  });
});

describe("AntigravitySummariesReader & top-level child exclusion", () => {
  it("parses space-separated timestamps, ignores year-0001 sentinels, and picks the first workspace URI", async () => {
    const f = await createSummariesFixture();
    const suppliedPath = join(f.root, "supplied-dir");
    const processPath = join(f.root, "process-dir");
    expect(parseAntigravitySummaryTime("0001-01-01 00:00:00+00:00")).toBe(
      undefined,
    );
    expect(parseAntigravitySummaryTime("")).toBe(undefined);
    expect(
      parseAntigravitySummaryTime("2026-11-21 17:10:18.409203+00:00"),
    ).toBe(Date.parse("2026-11-21T17:10:18.409203+00:00"));
    expect(
      parseAntigravityWorkspaceUri(
        JSON.stringify([
          pathToFileURL(suppliedPath).href,
          pathToFileURL(processPath).href,
        ]),
      ),
    ).toBe(suppliedPath);
  });

  it("sees post-open WAL commits, WAL schema upgrades, relatedIds ancestors, and atomic DB replacement", async () => {
    const f = await createSummariesFixture({ oldSchema: true });
    const insertOld = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?)",
    );
    try {
      insertOld.run(PARENT_ID, "Parent Session", f.projectUri);
    } finally {
      insertOld.finalize();
    }

    // Open and warm the reader BEFORE the WAL schema upgrade and child writes.
    expect((await f.reader.readRow(PARENT_ID))?.title).toBe("Parent Session");
    expect((await f.reader.readRow(PARENT_ID))?.isChild).toBe(false);
    expect((await f.reader.readChildStatuses([CHILD_ID]))?.size).toBe(0);
    expect((await f.snapshot([PARENT_ID])).hasParentIds).toBe(false);
    // Commit a WAL-only schema upgrade and insert descendants on the live writer.
    f.db.exec(`
      ALTER TABLE conversation_summaries ADD COLUMN agent_name TEXT NOT NULL DEFAULT '';
      ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT NOT NULL DEFAULT '';
      ALTER TABLE conversation_summaries ADD COLUMN nesting_depth INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE conversation_summaries ADD COLUMN status TEXT NOT NULL DEFAULT '';
      ALTER TABLE conversation_summaries ADD COLUMN not_fully_idle NUMERIC NOT NULL DEFAULT 0;
      ALTER TABLE conversation_summaries ADD COLUMN killed NUMERIC NOT NULL DEFAULT 0;
      ALTER TABLE conversation_summaries ADD COLUMN last_modified_time DATETIME NOT NULL DEFAULT '0001-01-01 00:00:00+00:00';
    `);
    const insertNew = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      insertNew.run(
        CHILD_ID,
        "",
        f.projectUri,
        "research",
        PARENT_ID,
        1,
        "CASCADE_RUN_STATUS_RUNNING",
        1,
        0,
        "0001-01-01 00:00:00+00:00",
      );
      insertNew.run(
        GRANDCHILD_ID,
        "Deep task",
        f.projectUri,
        "self",
        CHILD_ID,
        2,
        "CASCADE_RUN_STATUS_IDLE",
        0,
        0,
        "2026-11-21 17:05:00+00:00",
      );
    } finally {
      insertNew.finalize();
    }

    // Reused handle must observe both the WAL schema upgrade and the new rows.
    const childRow = await f.reader.readRow(CHILD_ID);
    expect(childRow?.parentConversationId).toBe(PARENT_ID);
    expect(childRow?.isChild).toBe(true);
    expect(childRow?.agentName).toBe("research");
    expect(
      (await f.reader.readChildStatuses([CHILD_ID]))?.get(CHILD_ID),
    ).toEqual({
      conversationId: CHILD_ID,
      parentConversationId: PARENT_ID,
      status: "CASCADE_RUN_STATUS_RUNNING",
      notFullyIdle: true,
      killed: false,
    });

    // Ancestor traversal via relatedIds reaches PARENT_ID from GRANDCHILD_ID.
    const ancestorSnap = await f.snapshot([], [GRANDCHILD_ID]);
    expect(ancestorSnap.hasParentIds).toBe(true);
    expect(ancestorSnap.truncated).toBe(false);
    expect(
      ancestorSnap.rows
        .map((r) => String(r.conversation_id))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual([PARENT_ID, CHILD_ID, GRANDCHILD_ID].sort());

    // Repeated calls reuse prepared statements without exceeding statement ceilings.
    for (let i = 0; i < 40; i++) {
      expect((await f.reader.readRow(CHILD_ID))?.parentConversationId).toBe(
        PARENT_ID,
      );
      expect((await f.snapshot([PARENT_ID])).rows).toHaveLength(3);
    }

    // Atomic replacement of conversation_summaries.db forces handle reopen.
    const replacementPath = join(f.cliDir, "replacement.db");
    const replacementDb = loadSqliteDriver()!.open(replacementPath);
    try {
      replacementDb.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT NOT NULL DEFAULT '',
          workspace_uris TEXT NOT NULL,
          parent_conversation_id TEXT NOT NULL DEFAULT ''
        );
      `);
      const ins = replacementDb.prepare(
        "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)",
      );
      ins.run(FOURTH_ID, "Replaced Title", f.projectUri, "");
      ins.finalize();
    } finally {
      replacementDb.close();
    }
    await rename(replacementPath, f.dbPath);
    await rm(`${f.dbPath}-wal`, { force: true });
    await rm(`${f.dbPath}-shm`, { force: true });
    expect((await f.reader.readRow(FOURTH_ID))?.title).toBe("Replaced Title");
    expect(await f.reader.readRow(CHILD_ID)).toBeUndefined();
  });

  it("never reuses a completed scan across connection or worker lifetimes", async () => {
    const f = await createSummariesFixture();
    const host = new ProviderSqliteWorkerHost();
    cleanup.push(() => host.close());
    const reader = new AntigravitySummariesReader(f.dbPath, {
      workerHost: host,
    });
    const initial = await reader.readActiveDirectChildren(PARENT_ID);
    expect(initial).toBeDefined();
    const scan = () =>
      reader.readActiveDirectChildren(PARENT_ID, {
        knownCompletedVersion: initial?.versionKey,
      });
    expect((await scan())?.skippedUnchanged).toBe(true);
    await host.closePath(f.dbPath);
    const reopened = await scan();
    expect(reopened?.children).toEqual([]);
    expect(reopened?.skippedUnchanged).toBeUndefined();
    expect(reopened?.versionKey).not.toBe(initial?.versionKey);
    // The next worker starts its connection counter at the same value as the first.
    await host.close();
    const recycled = await scan();
    expect(recycled?.children).toEqual([]);
    expect(recycled?.skippedUnchanged).toBeUndefined();
    expect(recycled?.versionKey).not.toBe(initial?.versionKey);
    expect(host.getStats().workersStarted).toBe(2);
  });

  it("evicts cached summaries handles after a failed store validation", async () => {
    const f = await createSummariesFixture();
    f.db.exec("PRAGMA journal_mode=DELETE");
    const first = await f.reader.readActiveDirectChildren(PARENT_ID);
    expect(first).toBeDefined();
    // A transient invalid sidecar leaves the database and its stamp untouched.
    const sidecar = `${f.dbPath}-shm`;
    await mkdir(sidecar);
    await expect(antigravitySummariesVersion(f.dbPath)).rejects.toThrow(
      "Invalid Antigravity summaries database file",
    );
    expect(await f.reader.readActiveDirectChildren(PARENT_ID)).toBeUndefined();
    await rm(sidecar, { recursive: true });
    const recovered = await f.reader.readActiveDirectChildren(PARENT_ID, {
      knownCompletedVersion: first?.versionKey,
    });
    expect(recovered?.children).toEqual([]);
    expect(recovered?.skippedUnchanged).toBeUndefined();
    expect(recovered?.versionKey).not.toBe(first?.versionKey);
  });

  it("discards an active-child query that completes after reader close", async () => {
    const { reader } = await createSummariesFixture();
    const pending = reader.readActiveDirectChildren(PARENT_ID);
    await reader.close();
    expect(await pending).toBeUndefined();
  });

  it("reuses unchanged lineage and rolls back a failed commit before retrying", async () => {
    const f = await createSummariesFixture();
    const worker = new URL(
      "../../src/storage/provider-sqlite-worker.mjs",
      import.meta.url,
    );
    // The second transaction fails. An unchanged repeat must hit the cache,
    // leaving the fault armed until a new question reaches SQLite.
    const script = `
      import { DatabaseSync } from "node:sqlite";
      import ${JSON.stringify(worker.href)};
      const exec = DatabaseSync.prototype.exec;
      let commits = 0;
      DatabaseSync.prototype.exec = function(sql) {
        if (sql === "COMMIT" && ++commits === 2) throw new Error("simulated commit failure");
        return exec.call(this, sql);
      };
    `;
    const host = new ProviderSqliteWorkerHost({
      workerUrl: new URL(`data:text/javascript,${encodeURIComponent(script)}`),
    });
    const reader = new AntigravitySummariesReader(f.dbPath, {
      workerHost: host,
    });
    try {
      const first = await reader.readRelationshipSnapshotAsync([PARENT_ID]);
      expect(await reader.readRelationshipSnapshotAsync([PARENT_ID])).toEqual(
        first,
      );
      await expect(
        reader.readRelationshipSnapshotAsync([CHILD_ID]),
      ).rejects.toThrow("simulated commit failure");
      expect(
        await reader.readRelationshipSnapshotAsync([CHILD_ID]),
      ).toMatchObject({ rows: [] });
    } finally {
      await reader.close();
      await host.close();
    }
  });

  it("bounds lineage snapshots accurately for exact-fit, deep chains, and wide trees", async () => {
    const f = await createSummariesFixture();
    const insert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      insert.run(PARENT_ID, "P", f.projectUri, "", "", 0, "", 0, 0, "");
      insert.run(CHILD_ID, "C", f.projectUri, "", PARENT_ID, 1, "", 0, 0, "");
      insert.run(
        GRANDCHILD_ID,
        "G",
        f.projectUri,
        "",
        CHILD_ID,
        2,
        "",
        0,
        0,
        "",
      );
      insert.run(
        FOURTH_ID,
        "F",
        f.projectUri,
        "",
        GRANDCHILD_ID,
        3,
        "",
        0,
        0,
        "",
      );
    } finally {
      insert.finalize();
    }

    // Passing a previously known child in relatedIds must still expand new descendants.
    const withRelated = await f.snapshot([PARENT_ID], [CHILD_ID]);
    expect(withRelated.truncated).toBe(false);
    expect(
      withRelated.rows
        .map((r) => String(r.conversation_id))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual([PARENT_ID, CHILD_ID, GRANDCHILD_ID, FOURTH_ID].sort());

    // Exact-fit 4-row tree must NOT report truncation (both unindexed and indexed).
    const exactFit = await f.snapshot([PARENT_ID], [], {
      maxRows: 4,
    });
    expect(exactFit.truncated).toBe(false);
    expect(exactFit.rows).toHaveLength(4);

    // A partial index that the wave-BFS query cannot use must NOT be selected,
    // and the unindexed fallback must cap source rows examined before filtering.
    f.db.exec(
      "CREATE INDEX idx_partial_parent ON conversation_summaries(parent_conversation_id) WHERE status = 'running'",
    );
    f.db.exec("BEGIN");
    const rootInsert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      for (let i = 0; i < 60; i++) {
        rootInsert.run(
          `root-${i}`,
          `R${i}`,
          f.projectUri,
          "",
          "",
          0,
          "",
          0,
          0,
          "",
        );
      }
      rootInsert.run(
        "late-child",
        "Late",
        f.projectUri,
        "",
        PARENT_ID,
        1,
        "",
        0,
        0,
        "",
      );
      f.db.exec("COMMIT");
    } finally {
      rootInsert.finalize();
    }
    const scanCapped = await f.snapshot([PARENT_ID], [], {
      maxRows: 10,
      maxScanRows: 10,
    });
    expect(scanCapped.truncated).toBe(true);
    expect(
      scanCapped.rows.some((r) => r.conversation_id === "late-child"),
    ).toBe(false);

    // Adding a usable full index on parent_conversation_id switches to indexed
    // wave BFS and finds the late child without scanning root rows.
    f.db.exec("DROP INDEX idx_partial_parent");
    f.db.exec(
      "CREATE INDEX idx_parent_conv ON conversation_summaries(parent_conversation_id)",
    );
    const indexedWithRelated = await f.snapshot([PARENT_ID], [CHILD_ID], {
      maxRows: 5,
      maxScanRows: 10,
    });
    expect(indexedWithRelated.truncated).toBe(false);
    expect(
      indexedWithRelated.rows
        .map((r) => String(r.conversation_id))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual(
      [PARENT_ID, CHILD_ID, GRANDCHILD_ID, FOURTH_ID, "late-child"].sort(),
    );

    // An analyzed composite index can cover `SELECT conversation_id` while
    // SQLite still plans a full table scan for the wider metadata projection.
    // The reader must explain the exact BFS query and switch back to the
    // bounded fallback.
    f.db.exec("DROP INDEX idx_parent_conv");
    f.db.exec(
      "CREATE INDEX idx_parent_covering ON conversation_summaries(parent_conversation_id, conversation_id)",
    );
    f.db.exec("BEGIN");
    const skewInsert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      for (let i = 0; i < 400; i++) {
        skewInsert.run(
          `skew-${i}`,
          `S${i}`,
          f.projectUri,
          "",
          `skew-p-${i % 40}`,
          1,
          "",
          0,
          0,
          "",
        );
      }
      f.db.exec("COMMIT");
    } finally {
      skewInsert.finalize();
    }
    f.db.exec("ANALYZE");
    const idOnlyStmt = f.db.prepare(
      "EXPLAIN QUERY PLAN SELECT conversation_id FROM conversation_summaries WHERE parent_conversation_id IN (SELECT value FROM json_each(?)) AND conversation_id NOT IN (SELECT value FROM json_each(?)) LIMIT ?",
    );
    const fullColsStmt = f.db.prepare(
      "EXPLAIN QUERY PLAN SELECT conversation_id, workspace_uris, title, parent_conversation_id FROM conversation_summaries WHERE parent_conversation_id IN (SELECT value FROM json_each(?)) AND conversation_id NOT IN (SELECT value FROM json_each(?)) LIMIT ?",
    );
    try {
      const idOnlyPlan = idOnlyStmt.all<{ detail: string }>(
        '["skew-p-0"]',
        "[]",
        10,
      );
      const fullColsPlan = fullColsStmt.all<{ detail: string }>(
        '["skew-p-0"]',
        "[]",
        10,
      );
      expect(idOnlyPlan.some((r) => /COVERING INDEX/i.test(r.detail))).toBe(
        true,
      );
      expect(
        fullColsPlan.some((r) => /SCAN conversation_summaries/i.test(r.detail)),
      ).toBe(true);
    } finally {
      idOnlyStmt.finalize();
      fullColsStmt.finalize();
    }
    const analyzedFallback = await f.snapshot([PARENT_ID], [], {
      maxRows: 10,
      maxScanRows: 10,
    });
    expect(analyzedFallback.truncated).toBe(true);
    expect(
      analyzedFallback.rows.some((r) => r.conversation_id === "late-child"),
    ).toBe(false);

    // Clean up extra rows and statistics before subsequent assertions below.
    f.db.exec("DROP INDEX idx_parent_covering");
    f.db.exec("DELETE FROM sqlite_stat1");
    f.db.exec(
      "DELETE FROM conversation_summaries WHERE conversation_id LIKE 'root-%' OR conversation_id LIKE 'skew-%' OR conversation_id = 'late-child'",
    );
    f.db.exec(
      "CREATE INDEX idx_parent_conv ON conversation_summaries(parent_conversation_id)",
    );

    expect((await f.snapshot([PARENT_ID])).rows).toHaveLength(4);

    const rowLimited = await f.snapshot([PARENT_ID], [], {
      maxRows: 2,
    });
    expect(rowLimited.truncated).toBe(true);
    expect(rowLimited.rows).toHaveLength(2);

    const depthLimited = await f.snapshot([PARENT_ID], [], {
      maxDepth: 1,
    });
    expect(depthLimited.truncated).toBe(true);

    const seedLimited = await f.snapshot([PARENT_ID, CHILD_ID], [], {
      maxSeeds: 1,
    });
    expect(seedLimited.truncated).toBe(true);

    // Complete 17-edge chain must NOT report truncation under default maxDepth=32.
    f.db.exec("BEGIN");
    const chainInsert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      let prev = "chain-00";
      chainInsert.run(prev, prev, f.projectUri, "", "", 0, "", 0, 0, "");
      for (let i = 1; i <= 17; i++) {
        const id = `chain-${String(i).padStart(2, "0")}`;
        chainInsert.run(id, id, f.projectUri, "", prev, i, "", 0, 0, "");
        prev = id;
      }
      // Wide 1-level tree exceeding maxRows stops scanning early and reports truncation.
      chainInsert.run("wide-root", "W", f.projectUri, "", "", 0, "", 0, 0, "");
      for (let i = 0; i < 200; i++) {
        chainInsert.run(
          `wide-child-${i}`,
          `C${i}`,
          f.projectUri,
          "",
          "wide-root",
          1,
          "",
          0,
          0,
          "",
        );
      }
      f.db.exec("COMMIT");
    } finally {
      chainInsert.finalize();
    }
    const chainSnap = await f.snapshot(["chain-00"]);
    expect(chainSnap.truncated).toBe(false);
    expect(chainSnap.rows).toHaveLength(18);

    const wideSnap = await f.snapshot(["wide-root"], [], {
      maxRows: 4,
    });
    expect(wideSnap.truncated).toBe(true);
    expect(wideSnap.rows).toHaveLength(4);

    const missing = new AntigravitySummariesReader(
      join(f.root, "missing", "conversation_summaries.db"),
    );
    await expect(
      missing.readRelationshipSnapshotAsync([PARENT_ID]),
    ).rejects.toThrow();
    expect(await missing.readRow(PARENT_ID)).toBeUndefined();
    await missing.close();
  });

  it.each([
    "WAL ctime and SHM rebuild",
    "same-mtime DB rewrite",
    "WAL commit",
  ] as const)(
    "shares bulk summaries across batches after %s during a read",
    async (change) => {
      const f = await createSummariesFixture({ oldSchema: true });
      if (change === "same-mtime DB rewrite") {
        f.db.exec("PRAGMA journal_mode=DELETE");
      }
      const ids = Array.from(
        { length: 17 },
        (_, index) =>
          `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      );
      const insert = f.db.prepare(
        "INSERT INTO conversation_summaries VALUES (?, 'Before', ?)",
      );
      for (const id of ids) insert.run(id, f.projectUri);
      insert.finalize();
      await Promise.all(
        ids.map((id) => writeFile(join(f.conversationsDir, `${id}.db`), "db")),
      );

      const readerOnly = change === "WAL ctime and SHM rebuild";
      if (readerOnly) {
        f.db.close();
        // Warm the sidecars with an ephemeral read, as after the first open
        // of a closed WAL database.
        await f.reader.readAllRowsAsync(ids.length, { keepOpen: false });
      }
      const beforeVersion = await antigravitySummariesVersion(f.dbPath);
      const ctimeOnlyPath =
        change === "same-mtime DB rewrite" ? f.dbPath : `${f.dbPath}-wal`;
      const shmPath = `${f.dbPath}-shm`;
      const realStat = fs.promises.stat.bind(fs.promises);
      const before = await realStat(ctimeOnlyPath);
      const beforeShm = readerOnly ? await realStat(shmPath) : undefined;
      let changed = false;
      const firstBatchSampled = Promise.withResolvers<void>();
      let firstBatchStats = 0;
      const statSpy = vi
        .mocked(fsp.stat)
        .mockImplementation(async (...args) => {
          const found = await realStat(...args);
          if (!changed && args[0] === ctimeOnlyPath) {
            firstBatchStats += 1;
            if (firstBatchStats === 8) firstBatchSampled.resolve();
          }
          if (changed && args[0] === ctimeOnlyPath) {
            // Model Linux's fchown and a DB writer that restores mtime,
            // independent of the host's file timestamp resolution.
            found.ctimeMs = before.ctimeMs + 1000;
            if (change !== "WAL commit") found.mtimeMs = before.mtimeMs;
          }
          if (changed && beforeShm && args[0] === shmPath) {
            found.mtimeMs = beforeShm.mtimeMs + 1000;
          }
          return found;
        });
      const readAll = AntigravitySummariesReader.prototype.readAllRowsAsync;
      const bulk = vi
        .spyOn(AntigravitySummariesReader.prototype, "readAllRowsAsync")
        .mockImplementationOnce(async function (
          this: AntigravitySummariesReader,
          ...args
        ) {
          const result = await readAll.apply(this, args);
          // Let every lookup in the first batch sample the pre-change version
          // before mutating the store so a late stat cannot start batch 2's
          // bulk read while batch 1 is still in flight.
          await firstBatchSampled.promise;
          if (!readerOnly) {
            f.db.exec("UPDATE conversation_summaries SET title = 'After!'");
          }
          changed = true;
          return result;
        });
      const read = (batch: string[]) =>
        Promise.all(
          batch.map(
            async (id) =>
              (
                await readAntigravityMetadata(f.conversationsDir, id, {
                  summaryBulkLimit: ids.length,
                })
              )?.title,
          ),
        );
      try {
        expect(await read(ids.slice(0, 8))).toEqual(Array(8).fill("Before"));
        const afterVersion = await antigravitySummariesVersion(f.dbPath);
        expect(afterVersion?.key).not.toBe(beforeVersion?.key);
        if (readerOnly) {
          expect(afterVersion?.withoutWalCtime).toBe(
            beforeVersion?.withoutWalCtime,
          );
        } else {
          expect(afterVersion?.withoutWalCtime).not.toBe(
            beforeVersion?.withoutWalCtime,
          );
        }
        const title = readerOnly ? "Before" : "After!";
        expect(await read(ids.slice(8, 16))).toEqual(Array(8).fill(title));
        expect(await read(ids.slice(16))).toEqual([title]);
        expect(bulk).toHaveBeenCalledTimes(readerOnly ? 1 : 2);
      } finally {
        firstBatchSampled.resolve();
        bulk.mockRestore();
        statSpy.mockRestore();
      }
    },
  );

  it("shares a bulk read with a lookup that sampled the WAL before its ctime bump", async () => {
    const f = await createSummariesFixture({ oldSchema: true });
    await writeFile(join(f.conversationsDir, `${PARENT_ID}.db`), "parent");
    const insert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, 'Parent', ?)",
    );
    insert.run(PARENT_ID, f.projectUri);
    insert.finalize();

    const reading = Promise.withResolvers<void>();
    const finishRead = Promise.withResolvers<void>();
    const sampled = Promise.withResolvers<void>();
    const finishStat = Promise.withResolvers<void>();
    const wal = `${f.dbPath}-wal`;
    let holdStat = false;
    let bumped = false;
    const stat = fs.promises.stat.bind(fs.promises);
    const before = await stat(wal);
    const statSpy = vi.mocked(fsp.stat).mockImplementation(async (...args) => {
      const info = await stat(...args);
      if (args[0] === wal) {
        if (bumped) info.ctimeMs = before.ctimeMs + 1000;
        if (holdStat) {
          holdStat = false;
          sampled.resolve();
          await finishStat.promise;
        }
      }
      return info;
    });
    const readAll = AntigravitySummariesReader.prototype.readAllRowsAsync;
    const bulk = vi
      .spyOn(AntigravitySummariesReader.prototype, "readAllRowsAsync")
      .mockImplementationOnce(async function (
        this: AntigravitySummariesReader,
        ...args
      ) {
        const result = await readAll.apply(this, args);
        reading.resolve();
        await finishRead.promise;
        bumped = true;
        return result;
      });
    const lookup = () =>
      readAntigravityMetadata(f.conversationsDir, PARENT_ID, {
        summaryBulkLimit: 8,
      });
    const first = lookup();
    let overlapping: ReturnType<typeof lookup> | undefined;
    try {
      await Promise.race([
        reading.promise,
        first.then(() => {
          throw new Error("Expected a bulk read");
        }),
      ]);
      holdStat = true;
      overlapping = lookup();
      await sampled.promise;
      finishRead.resolve();
      expect((await first)?.title).toBe("Parent");
      finishStat.resolve();
      expect((await overlapping)?.title).toBe("Parent");
      expect(bulk).toHaveBeenCalledTimes(1);
    } finally {
      finishRead.resolve();
      finishStat.resolve();
      await Promise.allSettled([first, overlapping]);
      bulk.mockRestore();
      statSpy.mockRestore();
    }
  });

  it("falls back to a strict point read on an incomplete bulk-cache miss", async () => {
    const f = await createSummariesFixture();
    await writeFile(join(f.conversationsDir, `${PARENT_ID}.db`), "parent");
    await writeFile(join(f.conversationsDir, `${CHILD_ID}.db`), "child");
    const insert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      insert.run(PARENT_ID, "Parent", f.projectUri, "", "", 0, "", 0, 0, "");
      insert.run(
        CHILD_ID,
        "",
        f.projectUri,
        "research",
        PARENT_ID,
        1,
        "",
        0,
        0,
        "",
      );
    } finally {
      insert.finalize();
    }
    const meta = await readAntigravityMetadata(f.conversationsDir, CHILD_ID, {
      summaryBulkLimit: 1,
    });
    expect(meta?.isChild).toBe(true);
    expect(meta?.parentConversationId).toBe(PARENT_ID);

    // A point-read failure on a capped cache miss must propagate, never default to root.
    // The row just read holds only until the index changes.
    f.db.exec("UPDATE conversation_summaries SET agent_name = 'again'");
    const pointSpy = vi
      .spyOn(AntigravitySummariesReader.prototype, "readRowStrictAsync")
      .mockRejectedValueOnce(new Error("simulated sqlite point-read failure"));
    try {
      await expect(
        readAntigravityMetadata(f.conversationsDir, CHILD_ID, {
          summaryBulkLimit: 1,
        }),
      ).rejects.toThrow("simulated sqlite point-read failure");
    } finally {
      pointSpy.mockRestore();
    }
  });

  it("summarizes from the summaries index without starting agy, excluding a child once linked", async () => {
    if (process.platform === "win32") return;
    const f = await createSummariesFixture();
    await writeFile(join(f.conversationsDir, `${CHILD_ID}.db`), "child");
    const insert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      insert.run(
        CHILD_ID,
        "Initially Root",
        f.projectUri,
        "",
        "",
        0,
        "",
        0,
        0,
        "",
      );
    } finally {
      insert.finalize();
    }
    const started = join(f.root, "agy-started");
    const peerBin = join(f.root, "agy");
    await writeFile(
      peerBin,
      `#!/bin/sh\necho started >> '${started}'\nexit 1\n`,
    );
    await chmod(peerBin, 0o755);
    vi.stubEnv("GEMINI_HOME", f.root);
    vi.stubEnv("CLOUD_CODE_URL", "http://127.0.0.1:1");
    vi.stubEnv("ANTIGRAVITY_ACP_PATH", peerBin);
    const reader = new AntigravitySessionReader({
      projectPath: f.project,
      sessionsDir: f.conversationsDir,
    });
    try {
      const projectId = toUrlProjectId(f.project);
      expect((await reader.getSessionSummary(CHILD_ID, projectId))?.title).toBe(
        "Initially Root",
      );
      const link = f.db.prepare(
        "UPDATE conversation_summaries SET parent_conversation_id = ?, nesting_depth = 1 WHERE conversation_id = ?",
      );
      try {
        link.run(PARENT_ID, CHILD_ID);
      } finally {
        link.finalize();
      }
      expect(await reader.getSessionSummary(CHILD_ID, projectId)).toBeNull();
      await expect(readFile(started, "utf8")).rejects.toThrow();
    } finally {
      await reader.close();
    }
  });

  it("enforces physical store boundaries against symlinked conversations dirs and summaries DBs", async () => {
    const f = await createSummariesFixture();
    await writeFile(join(f.conversationsDir, `${PARENT_ID}.db`), "parent");
    const insert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      insert.run(
        PARENT_ID,
        "Store A Title",
        f.projectUri,
        "",
        "",
        0,
        "CASCADE_RUN_STATUS_IDLE",
        0,
        0,
        "2026-11-21 17:00:00+00:00",
      );
    } finally {
      insert.finalize();
    }

    const storeB = join(f.root, "store-b");
    await mkdir(storeB, { recursive: true });
    const storeBConvs = join(storeB, "conversations");
    await symlink(f.conversationsDir, storeBConvs);
    const foreignDbPath = join(storeB, "conversation_summaries.db");
    const foreignDb = loadSqliteDriver()!.open(foreignDbPath);
    try {
      foreignDb.exec(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, parent_conversation_id TEXT);",
      );
      const ins = foreignDb.prepare(
        "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)",
      );
      ins.run(PARENT_ID, "Poisoned Foreign Title", f.projectUri, CHILD_ID);
      ins.finalize();
    } finally {
      foreignDb.close();
    }
    const viaAlias = await readAntigravityMetadata(storeBConvs, PARENT_ID);
    expect(viaAlias?.title).toBe("Store A Title");
    expect(viaAlias?.isChild).toBe(false);

    const storeC = join(f.root, "store-c");
    const storeCConvs = join(storeC, "conversations");
    await mkdir(storeCConvs, { recursive: true });
    await writeFile(join(storeCConvs, `${PARENT_ID}.db`), "parent");
    await symlink(foreignDbPath, join(storeC, "conversation_summaries.db"));
    await expect(
      readAntigravityMetadata(storeCConvs, PARENT_ID),
    ).rejects.toThrow("escapes");
  });

  it("treats overlong parent IDs as children and skips ACP on child reads", async () => {
    const f = await createSummariesFixture();
    await writeFile(join(f.conversationsDir, `${PARENT_ID}.db`), "parent");
    await writeFile(join(f.conversationsDir, `${CHILD_ID}.db`), "child");
    await writeFile(
      join(f.conversationsDir, `${GRANDCHILD_ID}.db`),
      "overlong",
    );
    const overlongParent = "x".repeat(1_200);
    const insert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      insert.run(PARENT_ID, "Parent", f.projectUri, "", "", 0, "", 0, 0, "");
      insert.run(
        CHILD_ID,
        "",
        f.projectUri,
        "research",
        PARENT_ID,
        1,
        "CASCADE_RUN_STATUS_RUNNING",
        1,
        0,
        "0001-01-01 00:00:00+00:00",
      );
      insert.run(
        GRANDCHILD_ID,
        "",
        f.projectUri,
        "research",
        overlongParent,
        1,
        "",
        0,
        0,
        "",
      );
    } finally {
      insert.finalize();
    }

    const childMeta = await readAntigravityMetadata(
      f.conversationsDir,
      CHILD_ID,
    );
    expect(childMeta?.isChild).toBe(true);
    expect(childMeta?.parentConversationId).toBe(PARENT_ID);
    const overlongMeta = await readAntigravityMetadata(
      f.conversationsDir,
      GRANDCHILD_ID,
    );
    expect(overlongMeta?.isChild).toBe(true);
    expect(overlongMeta?.parentConversationId).toBeUndefined();

    const scan = await new AntigravitySessionCatalogAdapter({
      sessionsDir: f.conversationsDir,
    }).scan({
      catalogEpoch: "test",
      targetGeneration: 1,
      mode: { kind: "complete" },
      signal: new AbortController().signal,
    });
    expect(scan.rows.map((r) => r.sessionId)).toEqual([PARENT_ID]);

    if (process.platform !== "win32") {
      const spyLog = join(f.root, "acp-spy.log");
      const spyBin = join(f.root, "acp-spy.cjs");
      await writeFile(
        spyBin,
        `#!/usr/bin/env node\nrequire('node:fs').appendFileSync(${JSON.stringify(spyLog)}, 'spawned\\n');\nprocess.exit(1);\n`,
      );
      await chmod(spyBin, 0o755);
      vi.stubEnv("ANTIGRAVITY_ACP_PATH", spyBin);
      const reader = new AntigravitySessionReader({
        projectPath: f.project,
        sessionsDir: f.conversationsDir,
      });
      try {
        const projectId = toUrlProjectId(f.project);
        expect(await reader.getSessionSummary(CHILD_ID, projectId)).toBeNull();
        expect(await reader.getSession(CHILD_ID, projectId)).toBeNull();
        expect(await readFile(spyLog, "utf8").catch(() => "")).toBe("");
      } finally {
        await reader.close();
      }
    }
  });

  it("invalidates RetainedSessionCollections before watcher startup, after baseline, via symlink, and without false rescan deletes", async () => {
    const f = await createSummariesFixture();
    await writeFile(join(f.conversationsDir, `${PARENT_ID}.db`), "parent");
    await writeFile(join(f.conversationsDir, `${CHILD_ID}.db`), "child");
    await writeFile(join(f.conversationsDir, `${GRANDCHILD_ID}.db`), "child2");
    const insert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      insert.run(PARENT_ID, "Parent", f.projectUri, "", "", 0, "", 0, 0, "");
      insert.run(CHILD_ID, "Unlinked 1", f.projectUri, "", "", 0, "", 0, 0, "");
      insert.run(
        GRANDCHILD_ID,
        "Unlinked 2",
        f.projectUri,
        "",
        "",
        0,
        "",
        0,
        0,
        "",
      );
    } finally {
      insert.finalize();
    }

    const aliasStore = join(f.root, "alias-store");
    await mkdir(aliasStore, { recursive: true });
    const aliasConvs = join(aliasStore, "conversations");
    await symlink(f.conversationsDir, aliasConvs);

    const eventBus = new EventBus();
    const profileDir = join(f.root, "profile");
    const profile = new DiscoverySqliteService({
      dataDir: profileDir,
      probeNetworkFilesystem: () => undefined,
    });
    const antigravityAdapter = new AntigravitySessionCatalogAdapter({
      sessionsDir: aliasConvs,
    });
    const adapters = createCollectionCatalogAdapters({
      scanner: {
        listFileCatalogProjects: async () => [],
      } as never,
      readerFactory: () => {
        throw new Error("unexpected file reader");
      },
      getCatalogFamilies: () => ["antigravity"],
      antigravitySessionsDir: aliasConvs,
    });
    const retained = new RetainedSessionCollections({
      dataDir: profileDir,
      database: profile.getDatabase(),
      eventBus,
      projectStores: () => [antigravityAdapter],
      adapters,
    });
    const watcherSpec = antigravitySessionWatcherSpec(aliasConvs);
    expect(watcherSpec.recursive).toBe(false);
    expect(watcherSpec.watchDir).toBe(f.conversationsDir);
    expect(watcherSpec.companionWatchDir).toEqual({
      dir: f.cliDir,
      files: ["conversation_summaries.db", "conversation_summaries.db-wal"],
    });
    await expect(antigravityAdapter.ownsPath(`${f.dbPath}-wal`)).resolves.toBe(
      true,
    );

    let baselineReady!: () => void;
    const baseline = new Promise<void>((resolve) => {
      baselineReady = resolve;
    });
    const watcher = new FileWatcher({
      ...watcherSpec,
      debounceMs: 20,
      eventBus,
      onInitialBaseline: () => {
        retained.observationReady("antigravity");
        baselineReady();
      },
    });
    cleanup.push(async () => {
      watcher.stop();
      await retained.dispose();
      profile.close();
    });

    await retained.refresh();
    expect(
      (await retained.read()).rows
        .map((r) => r.sessionId)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
    ).toEqual([PARENT_ID, CHILD_ID, GRANDCHILD_ID].sort());

    // 1) WAL lineage commit BEFORE watcher startup converges on baseline handover.
    const update = f.db.prepare(
      "UPDATE conversation_summaries SET parent_conversation_id = ?, nesting_depth = 1 WHERE conversation_id = ?",
    );
    try {
      update.run(PARENT_ID, CHILD_ID);
    } finally {
      update.finalize();
    }

    watcher.start();
    await baseline;
    await vi.waitFor(
      async () => {
        const rows = (await retained.read()).rows;
        expect(
          rows
            .map((r) => r.sessionId)
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)),
        ).toEqual([PARENT_ID, GRANDCHILD_ID].sort());
      },
      { timeout: 3000, interval: 25 },
    );

    // 2) WAL lineage commit AFTER baseline observed via companion watch.
    const update2 = f.db.prepare(
      "UPDATE conversation_summaries SET parent_conversation_id = ?, nesting_depth = 1 WHERE conversation_id = ?",
    );
    try {
      update2.run(PARENT_ID, GRANDCHILD_ID);
    } finally {
      update2.finalize();
    }
    await vi.waitFor(
      async () => {
        const rows = (await retained.read()).rows;
        expect(rows.map((r) => r.sessionId)).toEqual([PARENT_ID]);
      },
      { timeout: 3000, interval: 25 },
    );

    // 3) Fallback rescan must preserve unchanged companion files (no false delete).
    const deleteEvents: string[] = [];
    const unsubscribe = eventBus.subscribe((event) => {
      if (event.type === "file-change" && event.changeType === "delete") {
        deleteEvents.push(event.path);
      }
    });
    try {
      await (
        watcher as unknown as { runRescan(reason: "fallback"): Promise<void> }
      ).runRescan("fallback");
      expect(deleteEvents).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it("does not publish baseline readiness if stopped while companion file stat is in flight", async () => {
    const f = await createSummariesFixture();
    const eventBus = new EventBus();
    const onBaseline = vi.fn();
    const watcher = new FileWatcher({
      ...antigravitySessionWatcherSpec(f.conversationsDir),
      debounceMs: 20,
      eventBus,
      onInitialBaseline: onBaseline,
    });
    cleanup.push(async () => {
      watcher.stop();
    });
    let releaseStat!: () => void;
    let statEntered!: () => void;
    const entered = new Promise<void>((resolve) => {
      statEntered = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseStat = resolve;
    });
    const realStat = fs.promises.stat.bind(fs.promises);
    const statSpy = vi
      .spyOn(fs.promises, "stat")
      .mockImplementation(async (...args) => {
        if (String(args[0]).endsWith("conversation_summaries.db")) {
          statEntered();
          await gate;
        }
        return realStat(...args);
      });
    try {
      watcher.start();
      await entered;
      watcher.stop();
      releaseStat();
      await watcher.waitForInitialBaseline();
      expect(onBaseline).not.toHaveBeenCalled();
      expect(watcher.getInitialBaselineState()).toBe("stopped");
    } finally {
      releaseStat();
      statSpy.mockRestore();
    }
  });

  it("overlays child activity monotonically with insertion-order eviction", () => {
    const overlay = new ChildActivityOverlay(2);
    overlay.remember("a", "2026-11-21T17:00:00.000Z");
    overlay.remember("b", "2026-11-21T17:01:00.000Z");
    overlay.remember("a", "2026-11-21T17:02:00.000Z");
    overlay.remember("a", "2026-11-21T16:00:00.000Z");
    expect(overlay.get("a")).toBe("2026-11-21T17:02:00.000Z");
    overlay.remember("c", "2026-11-21T17:03:00.000Z");
    expect(overlay.get("a")).toBeUndefined();
    expect(overlay.get("b")).toBe("2026-11-21T17:01:00.000Z");

    const base = [
      {
        id: "b",
        parentSessionId: "p",
        updatedAt: "2026-11-21T17:00:00.000Z",
      },
      {
        id: "c",
        parentSessionId: "p",
        updatedAt: "2026-11-21T17:03:00.000Z",
      },
    ];
    const updated = overlay.overlay(base);
    expect(updated).not.toBe(base);
    expect(updated.map((c) => c.id)).toEqual(["c", "b"]);
    expect(updated.find((c) => c.id === "b")?.updatedAt).toBe(
      "2026-11-21T17:01:00.000Z",
    );
    expect(overlay.overlay(updated)).toBe(updated);
  });

  it("keeps conversation_summaries.db open across WAL writes and releases handles on LRU eviction and cleanup", async () => {
    await closeAntigravitySummaryReaders();
    const f = await createSummariesFixture();
    await writeFile(join(f.conversationsDir, `${PARENT_ID}.db`), "parent");
    const insert = f.db.prepare(
      "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    try {
      insert.run(
        PARENT_ID,
        "Initial Title",
        f.projectUri,
        "",
        "",
        0,
        "CASCADE_RUN_STATUS_IDLE",
        0,
        0,
        "2026-11-21 17:00:00+00:00",
      );
    } finally {
      insert.finalize();
    }

    const worker = getProviderSqliteWorker();
    const runSpy = vi.spyOn(worker, "run");
    const closePathSpy = vi.spyOn(worker, "closePath");
    try {
      const first = await readAntigravityMetadata(
        f.conversationsDir,
        PARENT_ID,
      );
      expect(first?.title).toBe("Initial Title");
      expect(runSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "antigravity.readRow",
          databasePath: f.dbPath,
          keepOpen: true,
        }),
      );
      expect(closePathSpy).not.toHaveBeenCalled();

      // A WAL write invalidates the row cache and re-reads while keeping the handle open.
      f.db.exec(
        `UPDATE conversation_summaries SET title = 'After WAL' WHERE conversation_id = '${PARENT_ID}'`,
      );
      const afterWal = await readAntigravityMetadata(
        f.conversationsDir,
        PARENT_ID,
        { summaryBulkLimit: 10 },
      );
      expect(afterWal?.title).toBe("After WAL");
      expect(runSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          op: "antigravity.readAllRows",
          databasePath: f.dbPath,
          keepOpen: true,
        }),
      );
      expect(closePathSpy).not.toHaveBeenCalled();

      // Explicit cleanup releases the worker handle so temp directory removal succeeds on Windows.
      await closeAntigravitySummaryReaders(f.dbPath);
      expect(closePathSpy).toHaveBeenCalledWith(f.dbPath);

      // Exceeding MAX_SUMMARY_CACHE_PATHS (16) evicts and closes the oldest path cleanly.
      closePathSpy.mockClear();
      const extraStores: Array<{
        root: string;
        conversationsDir: string;
        dbPath: string;
      }> = [];
      try {
        for (let i = 0; i < 17; i++) {
          const storeRoot = await realpath(
            await mkdtemp(join(tmpdir(), `ya-agy-evict-${i}-`)),
          );
          const proj = join(storeRoot, "project");
          const cli = join(storeRoot, "antigravity-cli");
          const convs = join(cli, "conversations");
          const summariesPath = join(cli, "conversation_summaries.db");
          await mkdir(proj, { recursive: true });
          await mkdir(convs, { recursive: true });
          await writeFile(join(convs, `${PARENT_ID}.db`), "parent");
          const storeDb = loadSqliteDriver()!.open(summariesPath);
          try {
            storeDb.exec(`
              PRAGMA journal_mode=WAL;
              CREATE TABLE conversation_summaries (
                conversation_id TEXT PRIMARY KEY,
                title TEXT NOT NULL DEFAULT '',
                workspace_uris TEXT NOT NULL
              );
            `);
            const ins = storeDb.prepare(
              "INSERT INTO conversation_summaries VALUES (?, ?, ?)",
            );
            ins.run(
              PARENT_ID,
              `Store ${i}`,
              JSON.stringify([pathToFileURL(proj).href]),
            );
            ins.finalize();
          } finally {
            storeDb.close();
          }
          extraStores.push({
            root: storeRoot,
            conversationsDir: convs,
            dbPath: summariesPath,
          });
          const meta = await readAntigravityMetadata(convs, PARENT_ID);
          expect(meta?.title).toBe(`Store ${i}`);
        }

        // Wait for the fire-and-forget eviction closePath to settle, then verify
        // the evicted store's temp directory can be removed immediately (even on Windows).
        await vi.waitFor(() => {
          expect(closePathSpy).toHaveBeenCalledWith(extraStores[0]!.dbPath);
        });
        await rm(extraStores[0]!.root, { recursive: true, force: true });
      } finally {
        await closeAntigravitySummaryReaders();
        for (const store of extraStores) {
          await rm(store.root, { recursive: true, force: true });
        }
      }
    } finally {
      runSpy.mockRestore();
      closePathSpy.mockRestore();
    }
  });
});
