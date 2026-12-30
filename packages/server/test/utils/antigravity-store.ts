import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { closeAntigravitySummaryReaders } from "../../src/sessions/antigravity-metadata.js";
import { loadSqliteDriver } from "../../src/storage/sqlite.js";

/**
 * Write an `agy` store's summaries index, the only place `agy` records each
 * conversation's workspace. `store` is the `antigravity-cli` directory; the
 * index is replaced, not merged.
 */
export async function writeAntigravitySummaries(
  store: string,
  rows: ReadonlyArray<{
    id: string;
    cwd: string;
    title?: string;
    /** `agy`'s step count; 0 for a conversation never prompted. */
    stepCount?: number;
    /** `agy`'s `last_user_input_time` text, e.g. `2026-12-02 03:16:53+00:00`. */
    lastUserInputTime?: string;
    /** `agy`'s `last_modified_time` text, e.g. `2026-12-02 03:16:53+00:00`. */
    lastModifiedTime?: string;
  }>,
): Promise<void> {
  await mkdir(join(store, "conversations"), { recursive: true });
  const path = join(store, "conversation_summaries.db");
  // Build in a private sibling file before replacing the target so a
  // background reader opening `path` concurrently cannot hold a read lock
  // across CREATE TABLE / INSERT and fail the write with SQLITE_BUSY.
  const tempPath = `${path}.${randomUUID()}.tmp`;
  try {
    const db = loadSqliteDriver()!.open(tempPath);
    try {
      db.exec(
        "CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', workspace_uris TEXT NOT NULL, step_count INTEGER, last_user_input_time TEXT, last_modified_time TEXT)",
      );
      const insert = db.prepare(
        "INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?)",
      );
      for (const row of rows)
        insert.run(
          row.id,
          row.title ?? "",
          JSON.stringify([pathToFileURL(row.cwd).href]),
          row.stepCount ?? null,
          row.lastUserInputTime ?? null,
          row.lastModifiedTime ?? null,
        );
      insert.finalize();
    } finally {
      db.close();
    }
    await closeAntigravitySummaryReaders(path);
    await rm(`${path}-wal`, { force: true });
    await rm(`${path}-shm`, { force: true });
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
