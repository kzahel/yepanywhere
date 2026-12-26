import { mkdir, rename, rm, stat, symlink } from "node:fs/promises";
import { join } from "node:path";
import { parseNativeSessionId, toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import {
  SessionFiles,
  foldCase,
  reportedFiles,
} from "../../src/sessions/catalog-adapters/accepted-store-index.js";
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
import { createCatalogSessionLookup } from "../../src/sessions/catalog-session-lookup.js";
import { OpenCodeSessionReader } from "../../src/sessions/opencode-reader.js";
import { getProviderSqliteWorker } from "../../src/storage/provider-sqlite-worker-host.js";
import { withFsCounters } from "../perf-budgets/helpers/fs-counter.js";
import {
  NO_FS,
  cleanups,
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

describe("a session file reported under another spelling", () => {
  /** What a disk with these files answers, minding case or not. */
  const reported = async (
    names: string[],
    {
      known,
      disk,
      mindsCase,
    }: Record<"known" | "disk", string[]> & {
      mindsCase: boolean;
    },
  ) => {
    const files = new SessionFiles();
    for (const file of known) files.set(file, `id of ${file}`);
    const found = await reportedFiles(
      names,
      files,
      async (name) =>
        disk.find((file) =>
          mindsCase ? file === name : foldCase(file) === foldCase(name),
        ),
      new AbortController().signal,
    );
    return found && Object.fromEntries(found);
  };

  it("is the one a filesystem that ignores case has", async () => {
    const known = ["p/abc", "p/other"];
    const on = (disk: string[]) => ({ known, disk, mindsCase: false });
    expect(await reported(["p/ABC"], on([]))).toEqual({
      "p/ABC": false,
      "p/abc": false,
    });
    const written = { "p/ABC": false, "p/abc": true };
    expect(await reported(["p/ABC"], on(["p/abc"]))).toEqual(written);
    expect(await reported(["p/abc", "p/ABC"], on(["p/abc"]))).toEqual(written);
    // Renamed, whichever name is reported.
    const renamed = { "p/ABC": true, "p/abc": false };
    expect(await reported(["p/ABC"], on(["p/ABC"]))).toEqual(renamed);
    expect(await reported(["p/abc"], on(["p/ABC"]))).toEqual(renamed);
  });

  it("is itself alone on a filesystem that minds case", async () => {
    const known = ["p/abc", "p/ABC"];
    const on = (disk: string[]) => ({ known, disk, mindsCase: true });
    expect(await reported(["p/ABC"], on(["p/abc"]))).toEqual({
      "p/ABC": false,
    });
    // Only a listing tells two files from one with two names.
    expect(await reported(["p/ABC"], on(known))).toBeUndefined();
  });

  it("leaves the catalog as a rebuild would", async () => {
    const f = await fixture({ sessions: SESSIONS });
    const grok = (directory: string) =>
      f.at.grokSession(f.project, directory, "summary.json");
    const legacy = (file: string, project?: string) =>
      f.at.legacy(file, project);
    await writeGrok(grok("abc"), f.project, "abc", "Grok lower");
    await writeLegacy(legacy("def"), "def", "Legacy lower");
    await f.refresh();
    const ignoresCase = await stat(grok("ABC")).then(
      () => true,
      () => false,
    );
    if (!ignoresCase) {
      await writeGrok(grok("ABC"), f.project, "ABC", "Grok upper");
      await writeLegacy(legacy("DEF"), "DEF", "Legacy upper");
      await f.refresh(grok("ABC"), legacy("DEF"));
      expect((await f.row("ABC"))?.title).toBe("Grok upper");
      await rm(join(grok("ABC"), ".."), { recursive: true });
      await rm(legacy("DEF"));
      const gone = await f.refresh(grok("ABC"), legacy("DEF"));
      expect(gone.counts).toMatchObject({ stat: 0, readFile: 0, readdir: 0 });
      expect(await f.row("ABC")).toBeUndefined();
      expect(await f.row("DEF")).toBeUndefined();
      expect((await f.row("abc"))?.title).toBe("Grok lower");
      expect((await f.row("def"))?.title).toBe("Legacy lower");
      return;
    }
    await writeGrok(grok("abc"), f.project, "abc", "Grok written");
    await writeLegacy(legacy("def"), "def", "Legacy written");
    const written = await f.refresh(grok("ABC"), legacy("DEF", "LEGACY"));
    expect(written.counts.readdir).toBe(1);
    expect((await f.row("abc"))?.location).toMatchObject({ path: grok("abc") });
    expect((await f.row("def"))?.title).toBe("Legacy written");

    await rename(join(grok("abc"), ".."), join(grok("ABC"), ".."));
    await rename(legacy("def"), legacy("DEF"));
    await f.refresh(grok("abc"), legacy("def"));
    expect((await f.row("abc"))?.location).toMatchObject({ path: grok("ABC") });
    expect((await f.row("def"))?.location).toMatchObject({
      path: legacy("DEF"),
    });

    await rm(join(grok("ABC"), ".."), { recursive: true });
    await rm(legacy("DEF"));
    const gone = await f.refresh(grok("aBc"), legacy("dEf", "LEGACY"));
    expect(gone.counts).toMatchObject({ stat: 0, readFile: 0, readdir: 0 });
    expect(await f.row("abc")).toBeUndefined();
    expect(await f.row("def")).toBeUndefined();

    f.closeDatabase();
    for (const suffix of ["", "-wal", "-shm"])
      await rm(`${f.at.database}${suffix}`, { force: true });
    await f.refresh(join(f.at.database, "..", "OPENCODE.db"));
    expect(await f.row("db-1")).toBeUndefined();
  });
});

describe("OpenCode's legacy tree", () => {
  it("lists a file by its extension on disk, however it is reported", async () => {
    const f = await fixture({ sessions: SESSIONS });
    await f.refresh();
    const file = f.at.legacy("file-1");
    const shouted = file.replace(/\.json$/, ".JSON");
    const ignoresCase = await stat(shouted).then(
      () => true,
      () => false,
    );
    await writeLegacy(file, "file-1", "Written");
    // Where case matters, the other spelling names another file.
    await f.refresh(ignoresCase ? shouted : file);
    expect((await f.row("file-1"))?.title).toBe("Written");

    await rename(file, shouted);
    // Where case matters the old name went, and must be reported itself.
    await f.refresh(...(ignoresCase ? [shouted] : [shouted, file]));
    expect(await f.row("file-1")).toBeUndefined();
    await rename(shouted, file);
    await f.refresh(file);
    expect((await f.row("file-1"))?.title).toBe("Written");
  });

  // Windows lets only privileged users link a file.
  it.skipIf(process.platform === "win32")(
    "lists a linked file under the link's own name",
    async () => {
      const f = await fixture({ sessions: SESSIONS });
      await f.refresh();
      const target = join(f.base, "elsewhere", "LINKED.json");
      await writeLegacy(target, "linked", "First");
      const file = f.at.legacy("linked");
      await symlink(target, file);
      await f.refresh(file);
      expect(await f.row("linked")).toMatchObject({
        title: "First",
        location: { path: file },
      });
      await writeLegacy(target, "linked", "Second");
      const upper = f.at.legacy("LINKED");
      const ignoresCase = await stat(upper).then(
        () => true,
        () => false,
      );
      await f.refresh(ignoresCase ? upper : file);
      expect(await f.row("linked")).toMatchObject({
        title: "Second",
        location: { path: file },
      });
      await rm(file);
      await f.refresh(ignoresCase ? upper : file);
      expect(await f.row("linked")).toBeUndefined();
    },
  );

  it("scopes its rows as their reader does when it alone is a link", async () => {
    const f = await fixture({ sessions: SESSIONS });
    const storageDir = join(f.root, "elsewhere", "storage");
    await mkdir(join(storageDir, ".."));
    await symlink(f.at.storage, storageDir, "junction");
    const owner = f.catalogOwner("linked", { openCodeStorageDir: storageDir });
    await owner.refresh();
    await writeLegacy(f.at.legacy("file-1"), "file-1", "Renamed");
    owner.invalidate(f.at.legacy("file-1"));
    await owner.refresh();

    const reader = new OpenCodeSessionReader({
      storageDir,
      databasePath: f.at.database,
      projectPath: f.project,
      opencodePath: join(f.root, "no-such-command"),
    });
    cleanups.push(() => reader.close());
    const projectId = toUrlProjectId(f.project);
    // One row from a whole scan, and one from its own change.
    for (const id of ["file-2", "file-1"]) {
      const native = await reader.getNativeSessionRef(parseNativeSessionId(id));
      const row = await f.row(id, owner);
      expect(row?.nativeStorageScope).toBe(join(f.root, "elsewhere"));
      expect(native?.storageScope).toBe(row?.nativeStorageScope);
      const lookup = createCatalogSessionLookup(owner, {
        identities: { resolveYa: () => ({ projectId, native }) },
        getMetadata: () => undefined,
      } as unknown as SessionMetadataService);
      const found = await lookup(projectId, crypto.randomUUID(), "opencode");
      expect(found?.sessionId).toBe(id);
    }
  });
});

describe("OpenCode's database", () => {
  it("shows no more than was published when it cannot be read after a restart", async () => {
    const f = await fixture({ sessions: SESSIONS });
    f.addToDatabase("file-1", "Migrated");
    f.db.exec("UPDATE session SET parent_id = 'db-1' WHERE id = 'file-1'");
    const before = f.catalogOwner("restarted");
    await before.refresh();
    const listed = async (owner = before) =>
      (await f.rows(owner)).map((row) => row.sessionId).sort();
    const published = await listed();
    expect(published).toContain("db-1");
    expect(published).not.toContain("file-1");
    await before.dispose();

    const run = vi
      .spyOn(getProviderSqliteWorker(), "run")
      .mockRejectedValue(new Error("database is locked"));
    const owner = f.catalogOwner("restarted");
    // Whole, then for a change to a file the database may supersede.
    await owner.refresh();
    expect(await listed(owner)).toEqual(published);
    const legacy = f.at.legacy("file-1");
    await writeLegacy(legacy, "file-1", "Stale");
    owner.invalidate(legacy);
    await owner.refresh();
    expect(await listed(owner)).toEqual(published);

    // The next change reads the database, and the store with it.
    run.mockRestore();
    f.db.exec("UPDATE session SET parent_id = NULL WHERE id = 'file-1'");
    owner.invalidate(legacy);
    await owner.refresh();
    expect((await f.row("file-1", owner))?.title).toBe("Migrated");
    await f.expectParity(owner);
  });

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
