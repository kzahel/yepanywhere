import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  NativeCatalogIndexes,
  type NativeCatalogOptions,
  nativeCatalogAdapters,
} from "../../src/sessions/catalog-adapters/native-catalog-registry.js";
import type {
  SessionCatalogRow,
  SessionCatalogScanContext,
} from "../../src/sessions/catalog-types.js";
import { SessionCatalogService } from "../../src/services/SessionCatalogService.js";
import { getProviderSqliteWorker } from "../../src/storage/provider-sqlite-worker-host.js";
import { withFsCounters } from "../perf-budgets/helpers/fs-counter.js";
import {
  NO_FS,
  cleanupTier2Stores,
  fixture,
  writeGrok,
  writeJson,
  writeLegacy,
} from "../perf-budgets/helpers/tier2-stores.js";

const SESSIONS = 5;

afterEach(cleanupTier2Stores);

/** One adapter's scans, published only when a test says so. */
function scanner(
  family: "grok" | "opencode",
  root: string,
  options: NativeCatalogOptions,
) {
  const indexes = new NativeCatalogIndexes();
  let generation = 0;
  const scan = async (
    paths?: string[],
    { epoch = "epoch", options: other = options } = {},
  ) => {
    const [adapter] = nativeCatalogAdapters([family], other, indexes);
    const scoped = paths
      ? adapter!.forChangedPaths!(new Set(paths), [])
      : adapter!;
    const context: SessionCatalogScanContext = {
      catalogEpoch: epoch,
      targetGeneration: generation + 1,
      mode: { kind: "complete" },
      signal: new AbortController().signal,
    };
    const { result, counts } = await withFsCounters({ root }, () =>
      scoped.scan(context),
    );
    return {
      counts,
      partial: result.partial === true,
      rows: [...(result.rows as Iterable<SessionCatalogRow>)].map(
        (row) => row.sessionId,
      ),
      removed: (result.removed ?? []).map((key) => key.sessionId),
      publish: () => {
        generation += 1;
        result.accepted?.({
          catalogEpoch: epoch,
          catalogGeneration: generation,
        });
      },
    };
  };
  return { scan, indexes };
}

describe("a native store's index", () => {
  it("changes only when a catalog accepts what was read", async () => {
    const f = await fixture({ sessions: SESSIONS });
    const child = join(f.at.grokSession(f.project, "grok-0"), "subagents");
    await mkdir(join(child, "grok-1"), { recursive: true });
    const grok = scanner("grok", f.base, f.at.options);
    const openCode = scanner("opencode", f.base, f.at.options);
    // Unpublished, a whole scan leaves nothing to scope the next by.
    await grok.scan();
    const summary = f.at.grokSession(f.project, "grok-0", "summary.json");
    const whole = await grok.scan([summary]);
    expect(whole.partial).toBe(false);
    whole.publish();
    (await openCode.scan()).publish();

    await rm(join(summary, ".."), { recursive: true });
    f.db.exec("DELETE FROM session WHERE id = 'db-1'");
    await writeLegacy(f.at.legacy("file-1"), "renamed", "Renamed");
    const files = [f.at.legacy("file-1"), `${f.at.database}-wal`];
    // Each publication that fails leaves the same change to be read again.
    for (let attempt = 0; attempt < 2; attempt++) {
      expect(await grok.scan([summary])).toMatchObject({
        partial: true,
        rows: ["grok-1"],
        removed: ["grok-0"],
      });
      const { rows, removed, partial } = await openCode.scan(files);
      expect(partial).toBe(true);
      expect(rows).toEqual(["renamed"]);
      expect(removed.sort()).toEqual(["db-1", "file-1"]);
    }
    const [first, second] = [
      await grok.scan([summary]),
      await grok.scan([summary]),
    ];
    first.publish();
    expect(await grok.scan([summary])).toMatchObject({
      partial: true,
      rows: [],
      removed: [],
    });
    (await openCode.scan(files)).publish();
    expect(await openCode.scan([files[1]!])).toMatchObject({
      partial: true,
      rows: [],
      removed: [],
    });

    // Facts a whole scan has since replaced are not changed by an older one.
    (await grok.scan()).publish();
    second.publish();
    expect((await grok.scan([summary])).partial).toBe(false);
  });

  it("answers only for the catalog lineage and the stores it was made from", async () => {
    const f = await fixture({ sessions: SESSIONS });
    const grok = scanner("grok", f.base, f.at.options);
    const openCode = scanner("opencode", f.base, f.at.options);
    (await grok.scan()).publish();
    (await openCode.scan()).publish();
    const summary = f.at.grokSession(f.project, "grok-1", "summary.json");
    const legacy = f.at.legacy("file-1");
    expect((await grok.scan([summary])).partial).toBe(true);
    expect((await openCode.scan([legacy])).partial).toBe(true);

    expect((await grok.scan([summary], { epoch: "reset" })).partial).toBe(
      false,
    );
    const otherDatabase = join(f.root, "other.db");
    const options = { ...f.at.options, openCodeDatabasePath: otherDatabase };
    const other = await openCode.scan([legacy], { options });
    expect(other.partial).toBe(false);
    expect(other.rows).not.toContain("db-1");

    grok.indexes.clear();
    openCode.indexes.clear();
    expect((await grok.scan([summary])).partial).toBe(false);
    expect((await openCode.scan([legacy])).partial).toBe(false);
  });

  it("is each catalog's own, though two read one store", async () => {
    const f = await fixture({ sessions: SESSIONS });
    const parent = f.at.grokSession(f.project, "grok-0");
    await mkdir(join(parent, "subagents", "grok-1"), { recursive: true });
    const other = f.catalogOwner("other");
    const owners = [f.collections, other];
    for (const owner of owners) await owner.refresh();

    await rm(parent, { recursive: true });
    f.addToDatabase("file-1", "Migrated");
    f.db.exec("DELETE FROM session WHERE id = 'db-1'");
    for (const owner of owners) {
      owner.invalidate(join(parent, "summary.json"));
      owner.invalidate(`${f.at.database}-wal`);
      await owner.refresh();
      expect(await f.row("grok-1", owner)).toBeDefined();
      expect(await f.row("db-1", owner)).toBeUndefined();
      await f.expectParity(owner);
    }
  });

  it("follows a catalog whose publication failed", async () => {
    const f = await fixture({ sessions: SESSIONS });
    await f.refresh();
    const summary = f.at.grokSession(f.project, "grok-1", "summary.json");
    await writeGrok(summary, f.project, "grok-1", "Renamed");
    vi.spyOn(
      SessionCatalogService.prototype as unknown as {
        commitPartial(): unknown;
      },
      "commitPartial",
    ).mockImplementationOnce(() => {
      throw new Error("disk full");
    });
    f.collections.invalidate(summary);
    await f.collections.refresh().catch(() => {});
    expect((await f.row("grok-1"))?.title).toBe("Grok 1");
    await f.refresh();
    expect((await f.row("grok-1"))?.title).toBe("Renamed");
    await rm(summary);
    expect((await f.refresh(summary)).counts.readdir).toBe(0);
    expect(await f.row("grok-1")).toBeUndefined();
  });
});

describe("OpenCode's database", () => {
  it("hides the legacy file of a session it holds as a child", async () => {
    const f = await fixture({ sessions: SESSIONS });
    f.addToDatabase("file-1", "Migrated");
    await f.refresh();
    expect((await f.row("file-1"))?.title).toBe("Migrated");
    f.db.exec("UPDATE session SET parent_id = 'db-1' WHERE id = 'file-1'");
    const wal = `${f.at.database}-wal`;
    const hidden = await f.refresh(wal);
    expect(hidden.emitted).toEqual([{ rows: 0, removed: 1, partial: true }]);
    expect(await f.row("file-1")).toBeUndefined();
    // Nor does a write to the file, or a whole scan, bring it back.
    await writeLegacy(f.at.legacy("file-1"), "file-1", "Stale");
    await f.refresh(f.at.legacy("file-1"));
    expect(await f.row("file-1")).toBeUndefined();
    await f.refresh(f.at.storage);
    expect(await f.row("file-1")).toBeUndefined();
    f.db.exec("UPDATE session SET parent_id = NULL WHERE id = 'file-1'");
    await f.refresh(wal);
    expect((await f.row("file-1"))?.title).toBe("Migrated");
  });

  it("reads no legacy file but the deleted sessions' own once it is empty", async () => {
    const f = await fixture({ sessions: SESSIONS });
    f.addToDatabase("file-1", "Migrated");
    await f.refresh();
    const wal = `${f.at.database}-wal`;
    f.db.exec("DELETE FROM session WHERE id = 'file-1'");
    expect((await f.refresh(wal)).counts).toMatchObject({
      stat: 1,
      readFile: 1,
      readdir: 0,
    });
    expect((await f.row("file-1"))?.title).toBe("File 1");

    f.db.exec("DELETE FROM session");
    const emptied = await f.refresh(wal);
    expect(emptied.counts).toEqual(NO_FS);
    expect(emptied.emitted).toEqual([
      { rows: 0, removed: SESSIONS, partial: true },
    ]);
    f.addToDatabase("file-2", "Migrated");
    await f.refresh(wal);

    // The file itself went, and is reported by another name.
    f.closeDatabase();
    for (const suffix of ["", "-wal", "-shm"])
      await rm(`${f.at.database}${suffix}`, { force: true });
    expect((await f.refresh(f.mirror.database)).counts).toMatchObject({
      stat: 1,
      readFile: 1,
      readdir: 0,
    });
    expect((await f.row("file-2"))?.title).toBe("File 2");
    expect(await f.rows()).toHaveLength(SESSIONS * 3);
  });

  it("keeps the sessions it last held while it cannot be read", async () => {
    const f = await fixture({ sessions: SESSIONS });
    f.addToDatabase("file-1", "Migrated");
    f.db.exec("UPDATE session SET parent_id = 'db-1' WHERE id = 'file-1'");
    await f.refresh();
    f.db.exec("UPDATE session SET title = 'Renamed' WHERE id = 'db-1'");
    f.db.exec("DELETE FROM session WHERE id = 'db-2'");
    const listed = async () =>
      (await f.rows()).map((row) => `${row.sessionId}: ${row.title}`).sort();
    const before = await listed();
    const unreadable = async (path: string) => {
      const run = vi
        .spyOn(getProviderSqliteWorker(), "run")
        .mockRejectedValue(new Error("database is locked"));
      f.collections.invalidate(path);
      await f.collections.refresh();
      run.mockRestore();
      expect(await listed()).toEqual(before);
    };
    await unreadable(`${f.at.database}-wal`);
    await unreadable(f.at.storage);

    // Any later change to the store reads what was missed.
    const legacy = f.at.legacy("file-3");
    await writeLegacy(legacy, "file-3", "Changed");
    const caughtUp = await f.refresh(legacy);
    expect(caughtUp.counts).toMatchObject({ readFile: 1, readdir: 0 });
    expect(caughtUp.databaseCalls).toBeGreaterThan(0);
    expect((await f.row("db-1"))?.title).toBe("Renamed");
    expect(await f.row("db-2")).toBeUndefined();
    await writeLegacy(legacy, "file-3", "Changed again");
    expect((await f.refresh(legacy)).databaseCalls).toBe(0);
  });

  it("lists the same one of two legacy files that claim an id", async () => {
    const f = await fixture({ sessions: SESSIONS });
    await writeJson(join(f.at.storage, "project", "another.json"), {
      id: "another",
      worktree: "/work/another",
    });
    await f.refresh();
    const twin = f.at.legacy("file-1", "another");
    await writeLegacy(twin, "file-1", "Twin");
    await f.refresh(twin);
    expect((await f.row("file-1"))?.title).toBe("Twin");
    await rm(twin);
    expect((await f.refresh(twin)).counts.readdir).toBe(0);
    expect((await f.row("file-1"))?.title).toBe("File 1");
  });
});
