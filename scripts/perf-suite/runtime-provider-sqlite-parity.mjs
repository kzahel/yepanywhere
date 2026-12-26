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
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { runOwned } from "./runtime-cleanup.mjs";
import { openWritable, startWriterProcess } from "./runtime-sqlite-writer.mjs";

const RUN_LIMIT_MS = 90_000;
/** Time enough for a replacement worker to start on a slow machine. */
const STALL_MS = 2_000;
const TICK_MS = 20;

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
async function contract({ ProviderSqliteWorkerHost, files, own, root }) {
  const host = new ProviderSqliteWorkerHost({ stallMs: 5_000 });
  own("the worker host", () => host.close());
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
  own("the writer", () => writer.close());
  const locker = startWriterProcess(files.rollback);
  own("the locker", () => locker.close());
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
  return answers;
}

/**
 * Hold the worker as hung storage would, past the host's stall limit. The job
 * it holds must be given up, the worker replaced, the event loop never
 * stopped, and the read that waited behind it answered by the replacement.
 */
async function recycle({ ProviderSqliteWorkerHost, files, own, root, worker }) {
  const directory = path.join(root, "barrier");
  await mkdir(directory, { mode: 0o700 });
  const hold = path.join(directory, "hold");
  const held = async () =>
    (await readFile(path.join(directory, "held"), "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean);
  const barrier = new URL("./sqlite-barrier.mjs", import.meta.url).href;
  const entry = path.join(root, "held-worker.mjs");
  await writeFile(
    entry,
    `import { parentPort } from "node:worker_threads";
import { holdJobs } from ${JSON.stringify(barrier)};
holdJobs(parentPort, ${JSON.stringify(directory)});
await import(${JSON.stringify(worker)});
`,
  );
  const host = new ProviderSqliteWorkerHost({
    stallMs: STALL_MS,
    workerUrl: pathToFileURL(entry),
  });
  own("the held worker host", () => host.close());
  const label = () =>
    host.run({
      op: "query",
      path: files.wal,
      sql: "SELECT label FROM items WHERE id = 1",
      mode: "get",
    });
  const before = portableAnswer(await label());
  assert.deepEqual(await held(), [], "a job was held before the barrier");
  assert.equal(host.getStats().workersStarted, 1);

  await writeFile(hold, "");
  let ticks = 0;
  const timer = setInterval(() => {
    ticks += 1;
  }, TICK_MS);
  own("the tick timer", async () => clearInterval(timer));
  const startedAt = performance.now();
  const stuck = label().then(
    () => "answered",
    (error) => error.message,
  );
  let waitingAnswered = false;
  const waiting = label().finally(() => {
    waitingAnswered = true;
  });
  // Judged below; until then a failure must not count as unhandled.
  waiting.catch(() => {});
  assert.equal(host.getStats().pendingJobs, 2, "the second read did not queue");
  const stalled = await stuck;
  const heldMs = performance.now() - startedAt;
  const ticksWhileHeld = ticks;
  const replaced = host.getStats();
  assert.equal(stalled, "Provider SQLite worker stalled");
  assert.ok(heldMs >= STALL_MS * 0.9, `given up after only ${heldMs} ms`);
  assert.ok(
    ticksWhileHeld >= STALL_MS / TICK_MS / 4,
    `the event loop ran ${ticksWhileHeld} times in ${heldMs} ms`,
  );
  assert.equal(replaced.workersFailed, 1, "the stuck worker was kept");
  assert.equal(replaced.workersStarted, 2, "no worker replaced it");
  assert.equal(waitingAnswered, false, "the held read was answered early");

  // The replacement meets the same barrier, then goes on once it is gone.
  while ((await held()).length < 2) {
    assert.ok(!waitingAnswered, "the replacement did not take the job over");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  const [first, second] = await held();
  assert.notEqual(second, first, "the same worker thread took the next job");
  await rm(hold);
  const after = portableAnswer(await waiting);
  assert.deepEqual(after, before);
  assert.deepEqual(portableAnswer(await label()), before);
  const { live, pendingJobs, workersFailed, workersStarted } = host.getStats();
  assert.deepEqual(
    { live, pendingJobs, workersFailed, workersStarted },
    { live: true, pendingJobs: 0, workersFailed: 1, workersStarted: 2 },
  );
  return { stalled, after, workersFailed, workersStarted };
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
  const storage = (file) =>
    pathToFileURL(path.resolve(values.storage, file)).href;
  const { ProviderSqliteWorkerHost } = await import(
    storage("provider-sqlite-worker-host.js")
  );
  const runtime = process.versions.bun
    ? `Bun ${process.versions.bun}`
    : `Node ${process.versions.node}`;
  const answers = await runOwned(RUN_LIMIT_MS, async (own) => {
    // macOS temporary paths are links, which the barrier refuses.
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "ya-provider-sqlite-")),
    );
    own("the fixture", () =>
      rm(root, { recursive: true, force: true, maxRetries: 5 }),
    );
    const checked = {
      ProviderSqliteWorkerHost,
      files: seed(root),
      own,
      root,
      worker: storage("provider-sqlite-worker.mjs"),
    };
    const [answered, stalled] = [
      await contract(checked),
      await recycle(checked),
    ];
    return { ...answered, stalled };
  });
  const matched =
    values.answers && settleAnswers(values.answers, runtime, answers);
  console.log(
    `PASS provider SQLite worker on ${runtime}: ` +
      `${Object.keys(answers).length} answers, one stalled worker replaced` +
      (matched ? `, identical to ${matched}` : ""),
  );
}

if (import.meta.main ?? process.argv[1] === import.meta.filename) await main();
