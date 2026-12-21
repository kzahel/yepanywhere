import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  CACHE_SCHEMA_STEPS,
  type CacheSchemaStep,
  openCacheDatabase,
} from "../../src/storage/cache-sqlite.js";
import {
  discoveryMigrationPrefix,
  migrateDiscoveryDatabase,
} from "../../src/storage/discovery-sqlite.js";
import { loadSqliteDriver } from "../../src/storage/sqlite.js";

const dataDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "ya-sqlite-cache-"));
  return {
    dir,
    file: join(dir, "cache.sqlite"),
    [Symbol.dispose]: () => rmSync(dir, { recursive: true, force: true }),
  };
};

const V1: CacheSchemaStep = {
  version: 1,
  sql: "CREATE TABLE facts(id TEXT PRIMARY KEY)",
  rebuild: true,
};
const ADD_COLUMN: CacheSchemaStep = {
  version: 2,
  sql: "ALTER TABLE facts ADD COLUMN size INTEGER",
};
const V2_REBUILD: CacheSchemaStep = {
  version: 2,
  sql: "CREATE TABLE facts(id TEXT PRIMARY KEY, size INTEGER)",
  rebuild: true,
};

/** Open at `steps`, returning the stored rows and why the file was replaced. */
function reopen(dir: string, steps: readonly CacheSchemaStep[]) {
  const onReset = vi.fn();
  const database = openCacheDatabase({ dataDir: dir, steps, onReset });
  try {
    const select = database.prepare("SELECT * FROM facts");
    const rows = select.all();
    select.finalize();
    return { rows, reset: onReset.mock.calls.map(([reason]) => reason) };
  } finally {
    database.close();
  }
}

function seed(dir: string) {
  const database = openCacheDatabase({ dataDir: dir, steps: [V1] });
  database.exec("INSERT INTO facts(id) VALUES ('kept')");
  database.close();
}

describe("rebuildable cache storage", () => {
  it("keeps rows across a plain step and discards them at a rebuild step", () => {
    using migrated = dataDir();
    seed(migrated.dir);
    expect(reopen(migrated.dir, [V1, ADD_COLUMN])).toEqual({
      rows: [{ id: "kept", size: null }],
      reset: [],
    });

    using rebuilt = dataDir();
    seed(rebuilt.dir);
    const result = reopen(rebuilt.dir, [V1, V2_REBUILD]);
    expect(result.rows).toEqual([]);
    expect(result.reset).toEqual([
      expect.stringContaining("schema 2 starts from an empty cache"),
    ]);
    // History before the latest rebuild is optional: the same file reopens.
    expect(reopen(rebuilt.dir, [V2_REBUILD]).reset).toEqual([]);
  });

  it("expires old Antigravity and Pi backfill rows while preserving live and other providers' media", () => {
    using data = dataDir();
    const previous = openCacheDatabase({
      dataDir: data.dir,
      steps: CACHE_SCHEMA_STEPS.filter(({ version }) => version <= 2),
    });
    try {
      const insert = previous.cached(`
        INSERT INTO media_index_items
          (id, session_id, project_id, provider, timestamp_ms, media_kind,
           source_kind, role, label, mime_type, source_locator, message_id, dedup_key)
        VALUES (?, ?, 'project', ?, 0, 'image', 'attachment', 'user', 'Image', 'image/png', ?, 'message', 'image')
      `);
      const checkpoint = previous.cached(`
        INSERT INTO media_index_checkpoints VALUES (?, ?, '["cursor",true]', 0)
      `);
      for (const provider of ["antigravity", "pi", "claude"]) {
        insert.run(`${provider}-native`, provider, provider, "{}");
        insert.run(`${provider}-live`, provider, provider, null);
        checkpoint.run(
          provider,
          JSON.stringify(["v1", "project", provider, "native"]),
        );
      }
    } finally {
      previous.close();
    }
    const current = openCacheDatabase({ dataDir: data.dir });
    try {
      expect(
        current.cached("SELECT id FROM media_index_items ORDER BY id").all(),
      ).toEqual([
        { id: "antigravity-live" },
        { id: "claude-live" },
        { id: "claude-native" },
        { id: "pi-live" },
      ]);
      expect(
        current.cached("SELECT session_id FROM media_index_checkpoints").all(),
      ).toEqual([{ session_id: "claude" }]);
    } finally {
      current.close();
    }
  });

  it("adds the media projection while preserving existing Claude cache data", () => {
    using data = dataDir();
    const previous = openCacheDatabase({
      dataDir: data.dir,
      steps: CACHE_SCHEMA_STEPS.slice(0, 1),
    });
    previous.exec(
      "INSERT INTO claude_transcript_tasks(generation,state) VALUES ('g','{}')",
    );
    previous.close();
    const current = openCacheDatabase({ dataDir: data.dir });
    try {
      expect(current.cached("PRAGMA user_version").get()).toEqual({
        user_version: CACHE_SCHEMA_STEPS.at(-1)?.version,
      });
      expect(
        current.cached("SELECT state FROM claude_transcript_tasks").get(),
      ).toEqual({ state: "{}" });
      expect(
        current
          .cached(
            "SELECT name FROM sqlite_schema WHERE name LIKE 'media_index_%' ORDER BY name",
          )
          .all(),
      ).toEqual([
        { name: "media_index_checkpoints" },
        { name: "media_index_feed" },
        { name: "media_index_items" },
        { name: "media_index_project_feed" },
        { name: "media_index_session_feed" },
      ]);
      expect(
        current.cached("PRAGMA table_info(media_index_items)").all(),
      ).not.toContainEqual(expect.objectContaining({ type: "BLOB" }));
    } finally {
      current.close();
    }
  });

  it("replaces a file it cannot use instead of refusing to start", () => {
    using newer = dataDir();
    seed(newer.dir);
    reopen(newer.dir, [V1, ADD_COLUMN]);
    expect(reopen(newer.dir, [V1]).reset).toEqual([
      expect.stringContaining("newer than this build"),
    ]);

    using corrupt = dataDir();
    writeFileSync(corrupt.file, "not a database, and long enough to be read");
    expect(reopen(corrupt.dir, [V1])).toMatchObject({ rows: [] });

    using failing = dataDir();
    seed(failing.dir);
    const broken = { version: 2, sql: "ALTER TABLE missing ADD COLUMN x" };
    expect(() =>
      openCacheDatabase({
        dataDir: failing.dir,
        steps: [V1, broken],
        onReset: () => {},
      }),
    ).toThrow(/Cannot rebuild/);
  });

  it("never deletes a file another connection has locked", () => {
    using data = dataDir();
    seed(data.dir);
    const holder = loadSqliteDriver()!.open(data.file);
    holder.exec("BEGIN EXCLUSIVE");
    try {
      const onReset = vi.fn();
      expect(() =>
        openCacheDatabase({ dataDir: data.dir, steps: [V1], onReset }),
      ).toThrow(/locked/);
      expect(onReset).not.toHaveBeenCalled();
      expect(existsSync(data.file)).toBe(true);
    } finally {
      holder.exec("ROLLBACK");
      holder.close();
    }
    expect(reopen(data.dir, [V1]).rows).toEqual([{ id: "kept" }]);
  });

  it("removes the Claude transcript tables from the discovery database", () => {
    using data = dataDir();
    const database = loadSqliteDriver()!.open(join(data.dir, "d.sqlite"));
    try {
      migrateDiscoveryDatabase(database, discoveryMigrationPrefix(37));
      database.exec(
        "INSERT INTO claude_transcript_tasks(generation,state) VALUES ('g','{}')",
      );
      migrateDiscoveryDatabase(database);
      const select = database.prepare(
        "SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'claude_transcript_%'",
      );
      expect(select.get<{ n: number }>()).toEqual({ n: 0 });
      select.finalize();
    } finally {
      database.close();
    }
  });
});
