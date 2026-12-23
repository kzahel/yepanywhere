/**
 * Seeds a Codex boot home's thread index from the operator's finished one.
 * Runs inside provider-sqlite-worker.mjs, which supplies the SQLite openers.
 * Contract: topics/session-boot-instructions.md#codex-thread-index.
 */

import { chmodSync, existsSync, linkSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Tables that describe the shared rollouts; all others are the operator's. */
const CARRIED_TABLES = new Set([
  "_sqlx_migrations",
  "backfill_state",
  "threads",
  "thread_spawn_edges",
  "thread_dynamic_tools",
]);
const INDEX_FILE = /^state_(\d+)\.sqlite$/;

/** The operator's current index; Codex renames the file per schema era. */
function operatorIndexName(home) {
  const era = (name) => Number(INDEX_FILE.exec(name)[1]);
  return readdirSync(home)
    .filter((name) => INDEX_FILE.test(name))
    .sort((a, b) => era(b) - era(a))[0];
}

function withDatabase(open, path, use) {
  const db = open(path);
  try {
    db.exec("PRAGMA busy_timeout = 1000");
    return use(db);
  } finally {
    db.close();
  }
}

function transaction(db, operation) {
  db.exec("BEGIN IMMEDIATE");
  try {
    operation();
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function tableNames(db) {
  return db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
    )
    .all()
    .map((row) => row.name);
}

function indexingComplete(db) {
  return (
    tableNames(db).includes("backfill_state") &&
    db.prepare("SELECT status FROM backfill_state WHERE id = 1").get()
      ?.status === "complete"
  );
}

function deletePrivateRows(db) {
  // Overwrite the rows too; they would otherwise survive in free pages.
  db.exec("PRAGMA secure_delete = ON");
  transaction(db, () => {
    for (const table of tableNames(db))
      if (!CARRIED_TABLES.has(table)) db.exec(`DELETE FROM "${table}"`);
  });
}

/**
 * Finish an interrupted index in place. Another Codex process may have the
 * file open, so it is never replaced; rows it already holds are kept.
 */
function completeIndex(db, snapshot) {
  db.prepare("ATTACH DATABASE ? AS seed").run(snapshot);
  const columns = (schema, table) =>
    db
      .prepare("SELECT name FROM pragma_table_info(?, ?)")
      .all(table, schema)
      .map((row) => row.name);
  transaction(db, () => {
    for (const table of ["threads", "thread_spawn_edges"]) {
      const seeded = new Set(columns("seed", table));
      const shared = columns("main", table)
        .filter((name) => seeded.has(name))
        .map((name) => `"${name}"`)
        .join(", ");
      db.exec(
        `INSERT OR IGNORE INTO main."${table}" (${shared}) SELECT ${shared} FROM seed."${table}"`,
      );
    }
    db.exec(
      `INSERT OR REPLACE INTO main.backfill_state
         (id, status, last_watermark, last_success_at, updated_at)
       SELECT id, status, last_watermark, last_success_at, updated_at
         FROM seed.backfill_state WHERE id = 1`,
    );
  });
}

/**
 * Returns `ready` when the home already has a finished index, `unavailable`
 * when the operator has none to copy, otherwise `created` or `completed`.
 * The caller removes `snapshotPath` afterwards.
 */
export function seedCodexThreadIndex(
  { operatorHome, home, snapshotPath },
  { openReadOnly, openWritable },
) {
  const name = operatorIndexName(operatorHome);
  if (!name) return "unavailable";
  const target = join(home, name);
  const targetReady = () =>
    withDatabase(openWritable, target, indexingComplete);
  if (existsSync(target) && targetReady()) return "ready";

  const usable = withDatabase(openReadOnly, join(operatorHome, name), (db) => {
    if (!indexingComplete(db)) return false;
    db.prepare("VACUUM INTO ?").run(snapshotPath);
    return true;
  });
  if (!usable) return "unavailable";
  chmodSync(snapshotPath, 0o600);
  withDatabase(openWritable, snapshotPath, deletePrivateRows);
  try {
    // Unlike rename, link never replaces an index a concurrent launch made.
    linkSync(snapshotPath, target);
    return "created";
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
  }
  return withDatabase(openWritable, target, (db) => {
    if (indexingComplete(db)) return "ready";
    completeIndex(db, snapshotPath);
    return "completed";
  });
}
