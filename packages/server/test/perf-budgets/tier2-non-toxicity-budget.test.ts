import type { Dirent } from "node:fs";
import fsp, { mkdir, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runIdleSweeps } from "../../src/lib/processIdleSweep.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createGlobalSessionsRoutes } from "../../src/routes/global-sessions.js";
import { createInboxRoutes } from "../../src/routes/inbox.js";
import { CopilotSessionCatalogAdapter } from "../../src/sessions/catalog-adapters/copilot-catalog-adapter.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import * as copilotTranscript from "../../src/sessions/copilot-transcript.js";
import { GrokSessionReader } from "../../src/sessions/grok-reader.js";
import { createTestSessionMetadataService } from "../utils/session-metadata-database.js";
import { withFsCounters } from "./helpers/fs-counter.js";
import {
  EMPTY_PROJECTS,
  NO_FS,
  SESSIONS,
  cleanups,
  cleanupTier2Stores,
  copilotId,
  fixture,
  seed,
  temporaryRoot,
  time,
  writeCopilot,
  writeGrok,
  writeJson,
  writeLegacy,
} from "./helpers/tier2-stores.js";

/** More file reads at once than this would starve other work of its share. */
const MAX_CONCURRENT_READS = 16;

afterEach(cleanupTier2Stores);

/** Runs `work`, noting the size of the largest map or set anything iterates. */
async function withLargestWalk<T>(work: () => Promise<T>) {
  let largest = 0;
  const restore: (() => void)[] = [];
  try {
    for (const prototype of [Map.prototype, Set.prototype] as {
      size: number;
    }[])
      for (const name of [
        Symbol.iterator,
        "entries",
        "keys",
        "values",
        "forEach",
      ]) {
        const original = Object.getOwnPropertyDescriptor(prototype, name)!;
        const iterate = original.value as (...args: unknown[]) => unknown;
        restore.push(() => Object.defineProperty(prototype, name, original));
        Object.defineProperty(prototype, name, {
          ...original,
          value(this: { size: number }, ...args: unknown[]) {
            largest = Math.max(largest, this.size);
            return iterate.apply(this, args);
          },
        });
      }
    const result = await work();
    return { result, largest };
  } finally {
    for (const undo of restore) undo();
  }
}

/** The names a listing of `directory` gives its caller, once it is made. */
function recordDirectory(directory: string): string[] {
  const names: string[] = [];
  const original = fsp.readdir;
  const restore = () => {
    fsp.readdir = original;
    syncBuiltinESMExports();
  };
  cleanups.push(restore);
  fsp.readdir = (async (...args: Parameters<typeof original>) => {
    const entries = await original(...args);
    if (args[0] === directory)
      for (const entry of entries as unknown as (string | Dirent)[])
        names.push(typeof entry === "string" ? entry : entry.name);
    return entries;
  }) as unknown as typeof original;
  syncBuiltinESMExports();
  return names;
}

describe("Tier-2 stores behind retained collections", () => {
  it("answers warm sidebar and Inbox reads without touching a provider store", async () => {
    const f = await fixture();
    await f.refresh();
    expect(await f.rows()).toHaveLength(SESSIONS * 4);
    const metadata = createTestSessionMetadataService(f.root);
    await metadata.initialize();
    cleanups.push(() => metadata.flushPendingWrites());
    const deps = {
      retainedCollections: f.collections,
      sessionMetadataService: metadata,
      scanner: {
        listProjects: () => {
          throw new Error("a retained read entered project discovery");
        },
      } as unknown as ProjectScanner,
      readerFactory: () => {
        throw new Error("a retained read entered provider history");
      },
    };
    const app = new Hono();
    app.route("/api/inbox", createInboxRoutes(deps));
    app.route("/api/sessions", createGlobalSessionsRoutes(deps));
    for (const url of [
      "/api/sessions/sidebar",
      "/api/inbox?summaryMode=retained",
    ]) {
      const get = async () => {
        const response = await app.request(url);
        expect(response.status).toBe(200);
        return response.text();
      };
      expect(await get(), url).toMatch(/grok-|db-|file-|0000-4000/);
      const reread = vi.spyOn(f.collections, "readRow");
      const warm = await f.measure(get);
      expect(warm.counts, url).toEqual(NO_FS);
      expect(warm.databaseCalls, url).toBe(0);
      // Nor is any row projected again: that costs SQL for each one it names.
      expect(reread, url).not.toHaveBeenCalled();
      reread.mockRestore();
    }
  });

  it("reads one changed Grok session, and hides a child its parent names", async () => {
    const f = await fixture();
    await f.refresh();
    const summary = (id: string) =>
      f.at.grokSession(f.project, id, "summary.json");
    // Its summary, transcript metadata, and its own list of subagents.
    const one = { stat: 2, readFile: 1, readdir: 1 };

    await writeGrok(summary("grok-3"), f.project, "grok-3", "Renamed");
    expect((await f.refresh(summary("grok-3"))).counts).toMatchObject(one);
    expect((await f.row("grok-3"))?.title).toBe("Renamed");

    await writeGrok(summary("grok-new"), f.project, "grok-new", "New");
    expect((await f.refresh(summary("grok-new"))).counts).toMatchObject(one);
    expect((await f.row("grok-new"))?.title).toBe("New");

    // Only chat_history.jsonl supplies the catalog's question preview.
    const transcript = f.at.grokSession(f.project, "grok-3", "updates.jsonl");
    await writeFile(transcript, "{}\n");
    expect((await f.refresh(transcript)).counts).toEqual(NO_FS);

    await rm(join(summary("grok-4"), ".."), { recursive: true });
    expect((await f.refresh(summary("grok-4"))).counts).toEqual({
      ...NO_FS,
      // Its project directory, and its own.
      lstat: 2,
    });
    expect(await f.row("grok-4")).toBeUndefined();

    // A published session becomes a child, and stays one when it is written.
    const meta = f.at.grokSession(
      f.project,
      "grok-3",
      "subagents",
      "grok-new",
      "meta.json",
    );
    await writeJson(meta, { subagent_id: "grok-new" });
    expect((await f.refresh(meta)).counts).toMatchObject(one);
    expect(await f.row("grok-new")).toBeUndefined();
    await writeGrok(summary("grok-new"), f.project, "grok-new", "Child");
    expect((await f.refresh(summary("grok-new"))).counts).toMatchObject(one);
    expect(await f.row("grok-new")).toBeUndefined();
  });

  it("settles Grok's hidden and contested sessions from what it knows", async () => {
    const f = await fixture();
    const parent = f.at.grokSession(f.project, "grok-0");
    await mkdir(join(parent, "subagents", "grok-1"), { recursive: true });
    await f.refresh();
    expect(await f.row("grok-1")).toBeUndefined();

    // Without its parent the child is a session of its own.
    await rm(parent, { recursive: true });
    const lost = await f.refresh(join(parent, "summary.json"));
    expect(lost.counts).toMatchObject({ stat: 2, readFile: 1, readdir: 1 });
    expect(lost.emitted).toEqual([{ rows: 1, removed: 1, partial: true }]);
    expect(await f.row("grok-1")).toBeDefined();

    // Two directories claim one id, and then one of them goes.
    const twin = f.at.grokSession(f.project, "twin", "summary.json");
    await writeGrok(twin, f.project, "grok-2", "Twin");
    expect((await f.refresh(twin)).counts.readdir).toBe(1);
    expect((await f.row("grok-2"))?.title).toBe("Twin");
    await rm(twin);
    expect((await f.refresh(twin)).counts.readdir).toBe(1);
    expect((await f.row("grok-2"))?.title).toBe("Grok 2");

    // A project's directory names no session, so the store is walked.
    const cwd = join(f.at.grok, encodeURIComponent(f.project));
    await rm(cwd, { recursive: true });
    expect((await f.refresh(cwd)).counts.readdir).toBeGreaterThan(
      EMPTY_PROJECTS,
    );
  });

  it("answers an OpenCode database change from the database alone", async () => {
    const f = await fixture();
    const full = await f.refresh();
    f.db.exec(
      `UPDATE session SET title = 'Renamed', time_updated = ${time(9)} WHERE id = 'db-1'`,
    );
    for (const suffix of ["-wal", "-shm", ""]) {
      const changed = await f.refresh(`${f.at.database}${suffix}`);
      expect(changed.counts, suffix).toEqual(NO_FS);
      expect(changed.databaseCalls).toBe(full.databaseCalls);
    }
    expect((await f.row("db-1"))?.title).toBe("Renamed");

    f.addToDatabase("db-new", "New");
    f.db.exec("UPDATE session SET parent_id = 'db-1' WHERE id = 'db-2'");
    f.db.exec("DELETE FROM session WHERE id = 'db-3'");
    // The database supersedes this legacy file while it holds the session.
    f.addToDatabase("file-5", "Migrated");
    const wal = `${f.at.database}-wal`;
    expect((await f.refresh(wal)).counts).toEqual(NO_FS);
    expect((await f.row("db-new"))?.title).toBe("New");
    expect(await f.row("db-2")).toBeUndefined();
    expect(await f.row("db-3")).toBeUndefined();
    expect((await f.row("file-5"))?.title).toBe("Migrated");

    f.db.exec("DELETE FROM session WHERE id = 'file-5'");
    const revived = await f.refresh(wal);
    expect(revived.counts).toMatchObject({ stat: 1, readFile: 1, readdir: 0 });
    expect(revived.emitted).toEqual([{ rows: 1, removed: 0, partial: true }]);
    expect((await f.row("file-5"))?.title).toBe("File 5");
  });

  it("reads one changed legacy OpenCode session", async () => {
    const f = await fixture();
    await f.refresh();
    const one = { stat: 1, readFile: 1, readdir: 0 };
    const edited = f.at.legacy("file-1");
    await writeLegacy(edited, "file-1", "Renamed");
    expect((await f.refresh(edited)).counts).toMatchObject(one);
    expect((await f.row("file-1"))?.title).toBe("Renamed");

    const added = f.at.legacy("file-new");
    await writeLegacy(added, "file-new", "New");
    expect((await f.refresh(added)).counts).toMatchObject(one);
    expect((await f.row("file-new"))?.title).toBe("New");

    await writeLegacy(added, "file-new", "Child", { parentID: "file-1" });
    expect((await f.refresh(added)).counts).toMatchObject(one);
    expect(await f.row("file-new")).toBeUndefined();

    // The database wins over a file, whichever is written last.
    f.addToDatabase("file-2", "Migrated");
    const superseded = f.at.legacy("file-2");
    await writeLegacy(superseded, "file-2", "Stale");
    await f.refresh(superseded, `${f.at.database}-wal`);
    expect((await f.row("file-2"))?.title).toBe("Migrated");

    await rm(edited);
    expect((await f.refresh(edited)).counts).toEqual({ ...NO_FS, lstat: 1 });
    expect(await f.row("file-1")).toBeUndefined();

    // Legacy messages are no part of a row; a moved project is all of its rows.
    const message = join(f.at.storage, "message", "file-3", "msg.json");
    await writeJson(message, {});
    expect((await f.refresh(message)).counts).toEqual(NO_FS);
    const descriptor = join(f.at.storage, "project", "legacy.json");
    await writeJson(descriptor, { id: "legacy", worktree: "/work/moved" });
    expect((await f.refresh(descriptor)).counts.readdir).toBeGreaterThan(1);
    expect((await f.row("file-3"))?.projectPath).toBe("/work/moved");
  });

  it("reads one changed Copilot session", async () => {
    const f = await fixture();
    await f.refresh();
    const edited = f.at.copilotSession(1);
    await writeCopilot(edited, 1, f.project, "Renamed");
    expect((await f.refresh(edited)).counts).toMatchObject({
      open: 1,
      lstat: 2,
      readdir: 0,
    });
    expect((await f.row(copilotId(1)))?.title).toBe("Renamed");

    const added = f.at.copilotSession(90);
    await writeCopilot(added, 90, f.project, "New");
    expect((await f.refresh(added)).counts).toMatchObject({
      open: 1,
      readdir: 0,
    });
    // The directory went, and only it was reported.
    await rm(join(edited, ".."), { recursive: true });
    expect((await f.refresh(join(edited, ".."))).counts).toMatchObject({
      open: 0,
      readdir: 0,
    });
    expect(await f.row(copilotId(1))).toBeUndefined();
  });

  it("scopes physical paths reported for stores configured through a link", async () => {
    const f = await fixture({ linked: true });
    await f.refresh();
    const summary = f.at.grokSession(f.project, "grok-1", "summary.json");
    const legacy = f.at.legacy("file-1");
    const events = f.at.copilotSession(1);
    await writeGrok(summary, f.project, "grok-1", "Renamed");
    await writeLegacy(legacy, "file-1", "Renamed");
    await writeCopilot(events, 1, f.project, "Renamed");
    f.db.exec("UPDATE session SET title = 'Renamed' WHERE id = 'db-1'");
    const paths = [summary, legacy, events, `${f.at.database}-wal`];
    // Only the changed Grok session's subagents are listed.
    expect((await f.refresh(...paths)).counts.readdir).toBe(1);
    for (const id of ["grok-1", "file-1", copilotId(1), "db-1"])
      expect((await f.row(id))?.title, id).toBe("Renamed");

    // Gone, and reported by a third name that no longer resolves.
    await Promise.all(
      [summary, events].map((path) =>
        rm(join(path, ".."), { recursive: true }),
      ),
    );
    await rm(legacy);
    f.db.exec("DELETE FROM session WHERE id = 'db-1'");
    const gone = await f.refresh(
      f.mirror.grokSession(f.project, "grok-1", "summary.json"),
      f.mirror.legacy("file-1"),
      f.mirror.copilotSession(1),
      `${f.mirror.database}-wal`,
    );
    expect(gone.counts.readdir).toBe(0);
    expect(await f.rows()).toHaveLength((SESSIONS - 1) * 4);
  });

  it("reads as much for one change in a large store as in a small one", async () => {
    const work = async (sessions: number) => {
      const f = await fixture({ sessions });
      await f.refresh();
      const change = async (apply: () => unknown, path: string) => {
        await apply();
        const { result, largest } = await withLargestWalk(() => f.report(path));
        const { counts, databaseCalls, emitted } = result;
        await f.expectParity();
        return { counts, databaseCalls, emitted, largest };
      };
      const summary = f.at.grokSession(f.project, "grok-1", "summary.json");
      const transcript = f.at.grokSession(f.project, "grok-1", "updates.jsonl");
      const wal = `${f.at.database}-wal`;
      return {
        grok: await change(
          () => writeGrok(summary, f.project, "grok-1", "Renamed"),
          summary,
        ),
        grokTranscript: await change(
          () => writeFile(transcript, "{}\n"),
          transcript,
        ),
        openCodeFile: await change(
          () => writeLegacy(f.at.legacy("file-1"), "file-1", "Renamed"),
          f.at.legacy("file-1"),
        ),
        openCodeDatabase: await change(
          () =>
            f.db.exec("UPDATE session SET title = 'Renamed' WHERE id = 'db-1'"),
          wal,
        ),
        openCodeRemoval: await change(
          () => f.db.exec("DELETE FROM session WHERE id = 'db-2'"),
          wal,
        ),
        copilot: await change(
          () => writeCopilot(f.at.copilotSession(1), 1, f.project, "Renamed"),
          f.at.copilotSession(1),
        ),
      };
    };
    const small = await work(5);
    const large = await work(SESSIONS);
    const emitted = (rows: number, removed = 0) => [
      { rows, removed, partial: true },
    ];
    expect(large).toMatchObject({
      grok: { emitted: emitted(1), databaseCalls: 0 },
      grokTranscript: { emitted: emitted(0), counts: NO_FS, databaseCalls: 0 },
      openCodeFile: { emitted: emitted(1), databaseCalls: 0 },
      openCodeDatabase: { emitted: emitted(1), counts: NO_FS },
      openCodeRemoval: { emitted: emitted(0, 1), counts: NO_FS },
      copilot: { emitted: emitted(1), databaseCalls: 0 },
    });
    for (const kind of Object.keys(large) as (keyof typeof large)[]) {
      const { largest, ...cost } = large[kind];
      const { largest: _, ...smallCost } = small[kind];
      expect(cost, kind).toEqual(smallCost);
      // One database query answers with every session, which is compared here.
      if (!kind.startsWith("openCodeDatabase") && kind !== "openCodeRemoval")
        expect(largest, kind).toBeLessThan(SESSIONS);
    }
  });

  it("refreshes from reported activity what the store's watcher would", async () => {
    const f = await fixture();
    await f.refresh();
    const active = async (sessionId: string) => {
      f.bus.emit({
        type: "session-updated",
        sessionId,
        projectId: toUrlProjectId(f.project),
        timestamp: new Date().toISOString(),
      });
      return f.report();
    };
    f.db.exec("UPDATE session SET title = 'Active' WHERE id = 'db-1'");
    const database = await active("db-1");
    expect(database.counts).toEqual(NO_FS);
    expect(database.databaseCalls).toBeGreaterThan(0);
    expect(database.emitted).toEqual([{ rows: 1, removed: 0, partial: true }]);
    expect((await f.row("db-1"))?.title).toBe("Active");

    // Grok's whole store is read, which also finds a session begun elsewhere.
    const elsewhere = f.at.grokSession(f.project, "elsewhere", "summary.json");
    await writeGrok(elsewhere, f.project, "elsewhere", "Elsewhere");
    const grok = await active("grok-1");
    expect(grok.counts.readdir).toBeGreaterThan(EMPTY_PROJECTS);
    expect(grok.databaseCalls).toBe(0);
    expect(grok.emitted).toEqual([
      { rows: SESSIONS + 1, removed: 0, partial: false },
    ]);
    expect(await f.row("elsewhere")).toBeDefined();
  });
});

describe("Tier-2 store scans", () => {
  it("walks the Grok store once for every project's reader, empty or not", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const root = await temporaryRoot();
    const { at, project } = await seed(root);
    const other = join(root, "other");
    await writeGrok(
      at.grokSession(other, "other", "summary.json"),
      other,
      "other",
      "Other",
    );
    const cwds = Array.from(
      { length: EMPTY_PROJECTS },
      (_, n) => `/work/empty-${n}`,
    );
    const readers = [...cwds, project, other].map((projectPath) => ({
      projectPath,
      reader: new GrokSessionReader({ sessionsDir: at.grok, projectPath }),
    }));
    cleanups.push(() => {
      for (const { reader } of readers) reader.close();
    });
    const files = () =>
      withFsCounters({ root: at.grok }, async () => {
        const lists = await Promise.all(
          readers.map(({ reader }) => reader.listSessionFiles(at.grok)),
        );
        return lists.map((list) => list.length);
      });
    const listed = [...cwds.map(() => 0), SESSIONS, 1];
    const cold = await files();
    expect(cold.result).toEqual(listed);
    const sessions = SESSIONS + 1;
    const cwdDirs = EMPTY_PROJECTS + 2;
    expect(cold.counts).toMatchObject({
      stat: sessions,
      readFile: sessions,
      // The store, each cwd directory, and each session's own subagents.
      readdir: 1 + cwdDirs + sessions,
    });

    // Settled, an empty project costs nothing and the others only their own.
    const warm = await files();
    expect(warm.result).toEqual(listed);
    expect(warm.counts).toMatchObject({
      stat: 0,
      readFile: 0,
      readdir: sessions,
    });

    // Later walks reread only what changed.
    await writeGrok(
      at.grokSession(project, "grok-1", "summary.json"),
      project,
      "grok-1",
      "Renamed, and longer",
    );
    vi.advanceTimersByTime(4_999);
    expect((await files()).counts).toMatchObject({ stat: 0, readFile: 0 });
    vi.advanceTimersByTime(1);
    expect((await files()).counts).toMatchObject({
      stat: sessions,
      readFile: 1,
      readdir: 1 + cwdDirs + sessions,
    });

    // Unused for five minutes, what the walk held is released.
    vi.advanceTimersByTime(299_999);
    runIdleSweeps(Date.now());
    expect((await files()).counts.readFile).toBe(0);
    vi.advanceTimersByTime(300_000);
    runIdleSweeps(Date.now());
    expect((await files()).counts.readFile).toBe(sessions);
  });

  it("holds the walks of no more than eight Grok stores", async () => {
    const root = await temporaryRoot();
    const read = async (n: number) => {
      const sessionsDir = join(root, `store-${n}`);
      const reader = new GrokSessionReader({ sessionsDir });
      const { result, counts } = await withFsCounters({ root }, () =>
        reader.listSessionFiles(sessionsDir),
      );
      reader.close();
      expect(result).toHaveLength(1);
      return counts.stat;
    };
    for (let n = 0; n < 9; n++) {
      const directory = join(root, `store-${n}`, "%2Fwork", "one");
      await writeGrok(join(directory, "summary.json"), "/work", "one", "One");
    }
    for (let n = 0; n < 9; n++) expect(await read(n)).toBe(1);
    expect(await read(8)).toBe(0);
    expect(await read(1)).toBe(0);
    expect(await read(0)).toBe(1);
  });

  it("finds a Grok session newer than the shared walk by its own directory", async () => {
    const root = await temporaryRoot();
    const { at } = await seed(root);
    const cwd = "/work/empty-0";
    const readers = [
      new GrokSessionReader({ sessionsDir: at.grok, projectPath: cwd }),
      new GrokSessionReader({ sessionsDir: at.grok }),
    ];
    const elsewhere = new GrokSessionReader({
      sessionsDir: at.grok,
      projectPath: "/work/empty-1",
    });
    cleanups.push(() => {
      for (const reader of [...readers, elsewhere]) reader.close();
    });
    expect(await readers[0]!.listSessions(toUrlProjectId(cwd))).toEqual([]);
    await writeGrok(
      at.grokSession(cwd, "late", "summary.json"),
      cwd,
      "late",
      "Late",
    );
    // The first finds it for every reader.
    for (const [index, reader] of readers.entries()) {
      const { result, counts } = await withFsCounters({ root: at.grok }, () =>
        reader.getSessionSummary("late", toUrlProjectId(cwd)),
      );
      expect(result?.title).toBe("Late");
      expect(counts).toMatchObject({ readFile: 2 - index, readdir: 0 });
    }
    expect(await elsewhere.getSessionFilePath("late")).toBeNull();
    const missing = await withFsCounters({ root: at.grok }, () =>
      elsewhere.getSessionFilePath("../empty-0/late"),
    );
    expect(missing).toMatchObject({ result: null, counts: NO_FS });
  });

  describe("for a Grok id the shared walk misses", () => {
    const WALK = { readdir: 1 + EMPTY_PROJECTS + 1 };

    /** Six readers of one project, and the walk they would then all trust. */
    async function warm() {
      vi.useFakeTimers({ toFake: ["Date"] });
      const root = await temporaryRoot();
      const { at, project } = await seed(root);
      const readers = Array.from(
        { length: 6 },
        () =>
          new GrokSessionReader({ sessionsDir: at.grok, projectPath: project }),
      );
      cleanups.push(() => {
        for (const reader of readers) reader.close();
      });
      const measure = <T>(work: () => Promise<T>) =>
        withFsCounters({ root: at.grok }, work);
      const rewarm = () => readers[0]!.getSessionFilePath("grok-9");
      await rewarm();
      return {
        project,
        readers,
        measure,
        rewarm,
        summary: (directory: string) =>
          at.grokSession(project, directory, "summary.json"),
        /** Every reader's answer, asked at once. */
        find: async (id: string) => {
          const { result, counts } = await measure(() =>
            Promise.all(readers.map((reader) => reader.getSessionFilePath(id))),
          );
          expect(new Set(result).size).toBe(1);
          return { path: result[0], counts };
        },
      };
    }

    it("finds a fresh session whose id is not its directory's name", async () => {
      const f = await warm();
      await writeGrok(f.summary("some-directory"), f.project, "late", "Late");
      const late = await f.find("late");
      expect(late.path).toBe(f.summary("some-directory"));
      // Six misses share one more walk.
      expect(late.counts).toMatchObject(WALK);

      vi.advanceTimersByTime(5_000);
      await f.rewarm();
      await writeGrok(f.summary("grok-1"), f.project, "replacement", "New");
      const replaced = await f.find("replacement");
      expect(replaced.path).toBe(f.summary("grok-1"));
      expect(replaced.counts).toMatchObject(WALK);
      expect((await f.find("grok-1")).path).toBeNull();

      // One closed while it waits answers nothing.
      vi.advanceTimersByTime(5_000);
      await f.rewarm();
      await writeGrok(f.summary("another"), f.project, "closing", "Closing");
      const closing = f.readers[0]!.getSessionFilePath("closing");
      f.readers[0]!.close();
      expect(await closing).toBeNull();
      expect(await f.readers[1]!.getSessionFilePath("closing")).toBe(
        f.summary("another"),
      );
    });

    it("walks the store once in five seconds for ids it does not have", async () => {
      const f = await warm();
      const [reader] = f.readers;
      const serial = (ids: string[]) =>
        f.measure(async () => {
          for (const id of ids)
            expect(await reader!.getSessionFilePath(id)).toBeNull();
        });
      const absent = ["gone", "gone", "gone", "lost", "missing", "never"];
      expect((await serial(absent)).counts).toMatchObject({
        ...WALK,
        readFile: 0,
        // The walk, and each lookup's own directory.
        stat: SESSIONS + absent.length,
      });
      expect((await serial(absent)).counts).toMatchObject({
        readdir: 0,
        stat: absent.length,
      });

      // A summary seen to have changed is not held back by those misses.
      await writeGrok(f.summary("grok-1"), f.project, "replacement", "New");
      expect(await reader!.getSessionFilePath("grok-1")).toBeNull();
      expect(await reader!.getSessionFilePath("replacement")).toBe(
        f.summary("grok-1"),
      );

      // Nor is an unlisted session for longer than the five seconds.
      await writeGrok(f.summary("some-directory"), f.project, "late", "Late");
      expect((await f.find("late")).path).toBeNull();
      vi.advanceTimersByTime(5_000);
      expect((await f.find("late")).path).toBe(f.summary("some-directory"));
    });
  });

  describe("of Copilot", () => {
    /** Holds every session's read once made, until it is let go. */
    async function held() {
      const root = await temporaryRoot();
      const { at } = await seed(root);
      const read = copilotTranscript.readCopilotTranscriptHead;
      const waiting: {
        id: string;
        finish(): void;
        fail(error: Error): void;
      }[] = [];
      const state = { running: 0, most: 0, calls: 0 };
      vi.spyOn(
        copilotTranscript,
        "readCopilotTranscriptHead",
      ).mockImplementation(async (...args) => {
        state.calls += 1;
        state.most = Math.max(state.most, ++state.running);
        try {
          const head = await read(...args);
          await new Promise<void>((finish, fail) => {
            waiting.push({ id: args[1], finish, fail });
          });
          return head;
        } finally {
          state.running -= 1;
        }
      });
      const listed = recordDirectory(at.copilot);
      const controller = new AbortController();
      const scan = new CopilotSessionCatalogAdapter(at.copilot).scan({
        catalogEpoch: "epoch",
        targetGeneration: 1,
        mode: { kind: "complete" },
        signal: controller.signal,
      });
      let settled = false;
      const settle = () => {
        settled = true;
      };
      scan.then(settle, settle);
      const isWaiting = (count: number) =>
        vi.waitFor(() => expect(waiting).toHaveLength(count), { interval: 1 });
      return {
        listed,
        scan,
        state,
        waiting,
        controller,
        isWaiting,
        isSettled: () => settled,
      };
    }
    const tick = () => new Promise((resolve) => setImmediate(resolve));

    it("reads at most sixteen sessions at once, and keeps their order", async () => {
      const { listed, scan, state, waiting, isWaiting } = await held();
      for (let left = SESSIONS; left > 0; left -= MAX_CONCURRENT_READS) {
        await isWaiting(Math.min(left, MAX_CONCURRENT_READS));
        // Each batch ends last listed first, in whatever order it was read.
        const batch = new Map(waiting.splice(0).map((read) => [read.id, read]));
        for (const id of listed.toReversed()) {
          const read = batch.get(id);
          if (!read) continue;
          read.finish();
          await tick();
        }
      }
      const rows = [...((await scan).rows as SessionCatalogRow[])];
      expect(listed).toHaveLength(SESSIONS);
      expect(rows.map((row) => row.sessionId)).toEqual(listed);
      expect(state).toEqual({
        running: 0,
        most: MAX_CONCURRENT_READS,
        calls: SESSIONS,
      });
    });

    it.each(["an abort", "a failed read"])(
      "starts no other read after %s, and waits for those running",
      async (cause) => {
        const { scan, state, waiting, controller, isWaiting, isSettled } =
          await held();
        await isWaiting(MAX_CONCURRENT_READS);
        const reads = waiting.splice(0);
        if (cause === "an abort") controller.abort(new Error("stopped"));
        else reads.splice(5, 1)[0]!.fail(new Error("stopped"));
        await tick();
        expect(isSettled()).toBe(false);
        for (const read of reads) read.finish();
        await expect(scan).rejects.toThrow("stopped");
        expect(state).toMatchObject({
          running: 0,
          calls: MAX_CONCURRENT_READS,
        });
      },
    );
  });
});
