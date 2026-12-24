import type { SqliteDatabase } from "./sqlite.js";

/**
 * The main database file as SQLite opened it: absolute, with symbolic links
 * resolved except on Windows. Undefined for an in-memory database.
 */
function databaseFile(database: SqliteDatabase): string | undefined {
  const statement = database.prepare("PRAGMA database_list");
  try {
    return (
      statement
        .all<{ name: string; file: string | null }>()
        .find(({ name }) => name === "main")?.file || undefined
    );
  } finally {
    statement.finalize();
  }
}

/** Whether two connections, or one given twice, write the same file. */
export function sharesDatabaseFile(
  left: SqliteDatabase,
  right: SqliteDatabase,
): boolean {
  const file = databaseFile(left);
  return file !== undefined && file === databaseFile(right);
}
