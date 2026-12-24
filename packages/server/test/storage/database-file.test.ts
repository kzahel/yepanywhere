import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { sharesDatabaseFile } from "../../src/storage/database-file.js";
import {
  openSqliteOrThrow,
  type SqliteDatabase,
} from "../../src/storage/sqlite.js";

let directory: string;
const opened: SqliteDatabase[] = [];
const open = (path: string) => {
  const database = openSqliteOrThrow(path);
  opened.push(database);
  return database;
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "yep-database-file-"));
});
afterEach(async () => {
  for (const database of opened.splice(0)) database.close();
  await rm(directory, { recursive: true, force: true });
});

it("matches connections by the file they write", () => {
  const first = open(join(directory, "a.sqlite"));
  expect(sharesDatabaseFile(first, first)).toBe(true);
  expect(sharesDatabaseFile(first, open(join(directory, "a.sqlite")))).toBe(
    true,
  );
  expect(sharesDatabaseFile(first, open(join(directory, "b.sqlite")))).toBe(
    false,
  );
});

it("never matches an in-memory database", () => {
  const memory = open(":memory:");
  expect(sharesDatabaseFile(memory, memory)).toBe(false);
  expect(sharesDatabaseFile(memory, open(":memory:"))).toBe(false);
});

it.skipIf(process.platform === "win32")(
  "matches a file reached through a linked directory",
  async () => {
    await mkdir(join(directory, "real"));
    await symlink(join(directory, "real"), join(directory, "link"));
    expect(
      sharesDatabaseFile(
        open(join(directory, "real", "a.sqlite")),
        open(join(directory, "link", "a.sqlite")),
      ),
    ).toBe(true);
  },
);
