import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProviderCatalogFamily } from "../../src/sessions/provider-catalog-family.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { closeAntigravitySummaryReaders } from "../../src/sessions/antigravity-metadata.js";
import { AntigravitySessionCatalogAdapter } from "../../src/sessions/catalog-adapters/antigravity-catalog-adapter.js";
import { createCollectionCatalogAdapters } from "../../src/sessions/catalog-adapters/collection-catalog-adapters.js";
import { getProviderSqliteWorker } from "../../src/storage/provider-sqlite-worker-host.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import { writeAntigravitySummaries } from "../utils/antigravity-store.js";
import { withFsCounters } from "./helpers/fs-counter.js";

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  closeTestDiscoveryDatabases();
});

const id = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function fixture(
  population: number,
  options: { linked?: boolean; families?: ProviderCatalogFamily[] } = {},
) {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "ya-agy-catalog-budget-")),
  );
  cleanup.push(async () => {
    await closeAntigravitySummaryReaders(
      join(store, "conversation_summaries.db"),
    );
    await rm(root, { recursive: true, force: true });
  });
  const project = join(root, "project");
  await mkdir(project);
  const store = join(root, "antigravity-cli");
  await writeAntigravitySummaries(
    store,
    Array.from({ length: population }, (_, n) => ({
      id: id(n),
      cwd: project,
      title: `Title ${n}`,
    })),
  );
  // Where the watcher reports changes, whatever path the store is known by.
  const physical = join(store, "conversations");
  const file = (n: number, suffix = "") =>
    join(physical, `${id(n)}.db${suffix}`);
  for (let n = 0; n < population; n++) await writeFile(file(n), "opaque");
  const sessionsDir = options.linked ? join(root, "linked") : physical;
  if (options.linked) await symlink(physical, sessionsDir, "junction");

  const families = options.families ?? ["antigravity"];
  const dataDir = join(root, "data");
  const retained = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    adapters: createCollectionCatalogAdapters({
      scanner: { listFileCatalogProjects: async () => [] } as never,
      readerFactory: () => {
        throw new Error("unexpected file reader");
      },
      getCatalogFamilies: () => families,
      antigravitySessionsDir: sessionsDir,
    }),
  });
  cleanup.push(() => retained.dispose());

  const index = (sql: string) => {
    const db = openSqliteOrThrow(join(store, "conversation_summaries.db"));
    try {
      db.exec(sql);
    } finally {
      db.close();
    }
  };
  /** One refresh for the changed paths, with the native work it did. */
  const refresh = async (...paths: string[]) => {
    const run = vi.spyOn(getProviderSqliteWorker(), "run");
    for (const path of paths) retained.invalidate(path);
    const { counts } = await withFsCounters({ root: physical }, () =>
      retained.refresh(),
    );
    const sql = run.mock.calls.map(([request]) => request.op);
    run.mockRestore();
    expect(retained.getState().refreshError).toBeUndefined();
    return { enumerations: counts.readdir, stats: counts.stat, sql };
  };
  const rows = async () =>
    (await retained.read()).rows
      .map((row) => ({ ...row }))
      .sort((a, b) => a.sessionId.localeCompare(b.sessionId));
  /** What a rebuild from nothing lists now. */
  const rebuilt = async () => {
    const scan = await new AntigravitySessionCatalogAdapter({
      sessionsDir,
    }).scan({
      catalogEpoch: "rebuild",
      targetGeneration: 1,
      mode: { kind: "complete" },
      signal: new AbortController().signal,
    });
    return scan.rows;
  };
  const expectParity = async () =>
    expect(await rows()).toEqual(
      (await rebuilt()).map((row) => expect.objectContaining(row)),
    );
  return {
    physical,
    project,
    store,
    file,
    index,
    refresh,
    rows,
    expectParity,
    families,
  };
}

describe("Antigravity catalog work for a change", () => {
  it("reads one changed conversation, from its database or WAL alone, whatever the store holds", async () => {
    const measured = [];
    for (const [population, linked] of [
      [4, false],
      [40, true],
    ] as const) {
      const f = await fixture(population, { linked });
      // Eight conversations are read at once; they share one index read.
      expect(await f.refresh()).toMatchObject({
        enumerations: 1,
        sql: ["antigravity.readAllRows"],
      });
      expect(await f.rows()).toHaveLength(population);

      const before = (await f.rows())[2]!;
      await writeFile(f.file(2, "-wal"), "new native activity");
      const wal = await f.refresh(f.file(2, "-wal"));
      expect((await f.rows())[2]!.sourceVersion).not.toBe(before.sourceVersion);

      // agy commits to the index as well, which gives it a new version.
      f.index(
        `UPDATE conversation_summaries SET title = 'Renamed' WHERE conversation_id = '${id(2)}'`,
      );
      const indexed = await f.refresh(f.file(2), f.file(2, "-shm"));
      expect((await f.rows())[2]!.title).toBe("Renamed");
      await f.expectParity();
      measured.push({ wal, indexed });
    }
    expect(measured[0]!.indexed).toMatchObject({
      enumerations: 0,
      sql: ["antigravity.readRow"],
    });
    // The index had not changed, so the full scan's read of it still holds.
    expect(measured[0]!.wal).toMatchObject({ enumerations: 0, sql: [] });
    expect(measured[1]).toEqual(measured[0]);
  });

  it("adds a new conversation and drops one that became a child without reading the others", async () => {
    const f = await fixture(12);
    await f.refresh();
    await writeFile(f.file(50), "opaque");
    f.index(
      `INSERT INTO conversation_summaries (conversation_id, title, workspace_uris) SELECT '${id(50)}', 'New', workspace_uris FROM conversation_summaries LIMIT 1`,
    );
    expect(await f.refresh(f.file(50))).toMatchObject({
      enumerations: 0,
      sql: ["antigravity.readRow"],
    });
    expect((await f.rows()).map((row) => row.sessionId)).toContain(id(50));

    f.index(
      `ALTER TABLE conversation_summaries ADD COLUMN parent_conversation_id TEXT; UPDATE conversation_summaries SET parent_conversation_id = '${id(0)}' WHERE conversation_id = '${id(3)}'`,
    );
    expect(await f.refresh(f.file(3, "-wal"))).toMatchObject({
      enumerations: 0,
      sql: ["antigravity.readRow"],
    });
    expect((await f.rows()).map((row) => row.sessionId)).not.toContain(id(3));
    await f.expectParity();
  });

  it("reads the index once for many changed conversations", async () => {
    const f = await fixture(40);
    await f.refresh();
    f.index("UPDATE conversation_summaries SET title = 'Again'");
    const changed = Array.from({ length: 30 }, (_, n) => f.file(n));
    expect(await f.refresh(...changed)).toMatchObject({
      enumerations: 0,
      sql: ["antigravity.readAllRows"],
    });
  });

  it("enumerates the store when a change does not name a surviving conversation", async () => {
    const f = await fixture(6);
    await f.refresh();
    const enumerates = async (...paths: string[]) => {
      expect((await f.refresh(...paths)).enumerations, paths.join()).toBe(1);
      await f.expectParity();
    };

    await rm(f.file(0));
    await enumerates(f.file(0));
    expect(await f.rows()).toHaveLength(5);

    // Only the old name was reported: the new one is found all the same.
    f.index(
      `UPDATE conversation_summaries SET conversation_id = '${id(60)}' WHERE conversation_id = '${id(1)}'`,
    );
    await rename(f.file(1), f.file(60));
    await enumerates(f.file(1));
    expect((await f.rows()).map((row) => row.sessionId)).toEqual(
      [2, 3, 4, 5, 60].map(id),
    );

    // The index names no conversation, even beside a path that does.
    f.index("UPDATE conversation_summaries SET title = 'Everywhere'");
    await enumerates(
      f.file(2, "-wal"),
      join(f.store, "conversation_summaries.db-wal"),
    );
    expect((await f.rows()).every((row) => row.title === "Everywhere")).toBe(
      true,
    );
    await enumerates(join(f.physical, "unrelated.txt"));
    await enumerates(f.physical);

    // The directory went, and only one of its files was reported.
    await rm(f.physical, { recursive: true });
    await f.refresh(f.file(2));
    expect(await f.rows()).toEqual([]);
  });

  it("enumerates a store the catalog has never read whole", async () => {
    const families: ProviderCatalogFamily[] = [];
    const f = await fixture(5, { families });
    await f.refresh();
    expect(await f.rows()).toEqual([]);
    families.push("antigravity");
    expect((await f.refresh(f.file(2, "-wal"))).enumerations).toBe(1);
    expect(await f.rows()).toHaveLength(5);
    // From then on a change is one conversation's.
    expect((await f.refresh(f.file(2))).enumerations).toBe(0);
    await f.expectParity();
  });
});
