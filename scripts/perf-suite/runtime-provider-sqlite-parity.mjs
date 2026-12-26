/**
 * Puts one contract to the provider SQLite worker host of a built server.
 * Run it under Node and then Bun with the same `--answers` file: the second
 * runtime must give the first one's answers exactly.
 *
 *   node scripts/perf-suite/runtime-provider-sqlite-parity.mjs --answers FILE
 *   bun  scripts/perf-suite/runtime-provider-sqlite-parity.mjs --answers FILE
 *
 * `--storage DIR` names another built `storage` directory to check.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { openWritable, startWriterProcess } from "./runtime-sqlite-writer.mjs";

const RUNTIME_FIELDS = new Set(["stamp", "source", "openId", "dataVersion"]);

/** An answer without what each open of a file decides for itself. */
export function portableAnswer(value) {
  if (value instanceof Uint8Array)
    return { blob: Buffer.from(value).toString("hex") };
  if (Array.isArray(value)) return value.map(portableAnswer);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key, field]) => field !== undefined && !RUNTIME_FIELDS.has(key),
        )
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([key, field]) => [key, portableAnswer(field)]),
    );
  return value;
}

function seed(root) {
  const files = {
    wal: path.join(root, "wal 项目.db"),
    rollback: path.join(root, "rollback.db"),
    summaries: path.join(root, "conversation_summaries.db"),
  };
  const wal = openWritable(files.wal);
  wal.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT, size REAL, body BLOB);
    INSERT INTO items VALUES
      (1, 'plain', 1.5, x'00ff10'),
      (2, '项目 – é', -0.25, NULL),
      (9007199254740991, NULL, NULL, x'');`);
  wal.close();
  const rollback = openWritable(files.rollback);
  rollback.exec(
    "CREATE TABLE items(id INTEGER); INSERT INTO items VALUES (1);",
  );
  rollback.close();
  const summaries = openWritable(files.summaries);
  summaries.exec(`PRAGMA journal_mode=WAL;
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', workspace_uris TEXT NOT NULL, step_count INTEGER, last_user_input_time TEXT, last_modified_time TEXT);
    INSERT INTO conversation_summaries VALUES
      ('one', 'First', '["file:///fixture"]', 3, '2026-12-01 10:00:00+00:00', '2026-12-01 10:05:00+00:00'),
      ('two', 'Second', '["file:///fixture"]', 4, '2026-12-02 10:00:00+00:00', '2026-12-02 10:05:00+00:00');`);
  summaries.close();
  return files;
}

/** Ask everything once, in order, and return what a client would be told. */
async function contract(ProviderSqliteWorkerHost, root) {
  const files = seed(root);
  const host = new ProviderSqliteWorkerHost({ stallMs: 5_000 });
  const answers = {};
  const ask = async (name, request) => {
    answers[name] = await host.run(request).then(portableAnswer, (error) => ({
      // Each driver has codes of its own for what SQLite itself reports.
      error: error.code === "ENOENT" ? "ENOENT" : error.message,
    }));
    return answers[name];
  };
  const all = (file, sql, extra = {}) => ({
    op: "query",
    path: file,
    sql,
    mode: "all",
    ...extra,
  });
  const writer = startWriterProcess(files.wal);
  const locker = startWriterProcess(files.rollback);
  try {
    await ask("values", all(files.wal, "SELECT * FROM items ORDER BY id"));
    await ask("parameters", {
      ...all(files.wal, "SELECT label FROM items WHERE id = ? OR label = ?", {
        params: [1, "项目 – é"],
      }),
    });
    await ask("noRow", {
      ...all(files.wal, "SELECT * FROM items WHERE id = 404"),
      mode: "get",
    });
    const batch = {
      op: "batchQuery",
      path: files.wal,
      transactional: true,
      keepOpen: true,
      steps: [
        { mode: "get", sql: "SELECT count(*) AS total FROM items" },
        { mode: "all", sql: "SELECT id FROM items ORDER BY id" },
      ],
    };
    await ask("snapshot", batch);
    await writer.run("INSERT INTO items VALUES (3, 'later', 0, NULL)");
    const later = await ask("snapshotAfterOutsideCommit", batch);
    assert.equal(later.results[0].total, 4, "an outside commit was missed");

    // A provider mid-transaction must not hold up or leak into a WAL read.
    await writer.run("BEGIN IMMEDIATE; DELETE FROM items");
    const during = await ask("readDuringOutsideTransaction", batch);
    assert.deepEqual(during, later, "an uncommitted change was read");
    await writer.run("ROLLBACK");

    // Without WAL the lock is the provider's: a failed read, not a hung one.
    await locker.run("BEGIN EXCLUSIVE; INSERT INTO items VALUES (2)");
    const locked = await ask(
      "exclusiveLock",
      all(files.rollback, "SELECT id FROM items"),
    );
    assert.match(locked.error, /locked/);
    await locker.run("COMMIT");
    await ask("afterLock", all(files.rollback, "SELECT id FROM items"));

    await ask("readOnly", all(files.wal, "DELETE FROM items"));
    await ask("syntaxError", all(files.wal, "SELECT FROM"));
    await ask("missingFile", all(path.join(root, "absent.db"), "SELECT 1"));
    await ask("missingStore", { ...batch, path: path.join(root, "absent.db") });
    await ask("antigravityRows", {
      op: "antigravity.readAllRows",
      databasePath: files.summaries,
      limit: 10,
    });
    await ask("antigravityRow", {
      op: "antigravity.readRow",
      databasePath: files.summaries,
      conversationId: "two",
    });
    assert.equal(host.getStats().workersFailed, 0);
    assert.equal(host.getStats().workersStarted, 1);

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 5);
    await ask("longQuery", {
      ...all(
        files.wal,
        "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 400000) SELECT sum(x) AS total FROM n",
      ),
      mode: "get",
    });
    clearInterval(timer);
    assert.ok(ticks >= 2, "a long query stopped the event loop");
  } finally {
    await writer.close();
    await locker.close();
    await host.close();
  }
  answers.stalled = await recycle(ProviderSqliteWorkerHost, files.wal);
  return answers;
}

/**
 * A query past the stall limit is given up, and the next one is answered. It
 * does end: neither runtime can interrupt SQLite, only stop waiting for it.
 */
async function recycle(ProviderSqliteWorkerHost, file) {
  const host = new ProviderSqliteWorkerHost({ stallMs: 200 });
  const read = (sql) => host.run({ op: "query", path: file, sql, mode: "get" });
  try {
    const slow = read(
      "WITH RECURSIVE n(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM n WHERE x < 20000000) SELECT max(x) FROM n",
    ).catch((error) => error.message);
    const next = read("SELECT label FROM items WHERE id = 1");
    const answer = { slow: await slow, next: portableAnswer(await next) };
    const { workersFailed, workersStarted } = host.getStats();
    return { ...answer, workersFailed, workersStarted };
  } finally {
    await host.close();
  }
}

/** Compares with the runtime that ran first, or records this one as first. */
export function settleAnswers(file, runtime, answers) {
  if (!existsSync(file)) {
    writeFileSync(file, `${JSON.stringify({ runtime, answers }, null, 1)}\n`);
    return null;
  }
  const first = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(
    JSON.parse(JSON.stringify(answers)),
    first.answers,
    `${runtime} answers differ from ${first.runtime}`,
  );
  return first.runtime;
}

async function main() {
  const { values } = parseArgs({
    options: {
      answers: { type: "string" },
      storage: { type: "string", default: "packages/server/dist/storage" },
    },
  });
  const { ProviderSqliteWorkerHost } = await import(
    pathToFileURL(
      path.resolve(values.storage, "provider-sqlite-worker-host.js"),
    ).href
  );
  const runtime = process.versions.bun
    ? `Bun ${process.versions.bun}`
    : `Node ${process.versions.node}`;
  const root = mkdtempSync(path.join(tmpdir(), "ya-provider-sqlite-"));
  try {
    const answers = await contract(ProviderSqliteWorkerHost, root);
    const matched =
      values.answers && settleAnswers(values.answers, runtime, answers);
    console.log(
      `PASS provider SQLite worker on ${runtime}: ` +
        `${Object.keys(answers).length} answers` +
        (matched ? `, identical to ${matched}` : ""),
    );
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) await main();
