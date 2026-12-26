import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createGlobalSessionsRoutes } from "../../src/routes/global-sessions.js";
import { createInboxRoutes } from "../../src/routes/inbox.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { createCollectionCatalogAdapters } from "../../src/sessions/catalog-adapters/collection-catalog-adapters.js";
import { CopilotSessionCatalogAdapter } from "../../src/sessions/catalog-adapters/copilot-catalog-adapter.js";
import {
  nativeCatalogAdapters,
  type NativeCatalogOptions,
} from "../../src/sessions/catalog-adapters/native-catalog-registry.js";
import {
  sessionCatalogRowKey,
  type SessionCatalogRow,
} from "../../src/sessions/catalog-types.js";
import * as copilotTranscript from "../../src/sessions/copilot-transcript.js";
import { GrokSessionReader } from "../../src/sessions/grok-reader.js";
import {
  closeProviderSqliteWorker,
  getProviderSqliteWorker,
} from "../../src/storage/provider-sqlite-worker-host.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import {
  type FsCounterSnapshot,
  withFsCounters,
} from "./helpers/fs-counter.js";

const SESSIONS = 50;
const EMPTY_PROJECTS = 20;
const FAMILIES = ["grok", "opencode", "copilot"] as const;
/** More file reads at once than this would starve other work of its share. */
const MAX_CONCURRENT_READS = 16;

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function temporaryRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ya-tier2-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // Runs first: SQLite files must be closed before their folder is removed.
  cleanups.push(closeProviderSqliteWorker);
  cleanups.push(closeTestDiscoveryDatabases);
  return root;
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}
const time = (n: number) => Date.UTC(2026, 10, 1) + n * 60_000;
const copilotId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** The three Tier-2 stores below `base`, whatever path names it. */
function stores(base: string) {
  const grok = join(base, "grok");
  const storage = join(base, "opencode", "storage");
  const database = join(base, "opencode", "opencode.db");
  const copilot = join(base, "copilot");
  return {
    grok,
    storage,
    database,
    copilot,
    options: {
      grokSessionsDir: grok,
      openCodeStorageDir: storage,
      openCodeDatabasePath: database,
      copilotSessionsDir: copilot,
    } satisfies NativeCatalogOptions,
    grokSession: (cwd: string, id: string, ...rest: string[]) =>
      join(grok, encodeURIComponent(cwd), id, ...rest),
    legacy: (id: string, project = "legacy") =>
      join(storage, "session", project, `${id}.json`),
    copilotSession: (n: number) => join(copilot, copilotId(n), "events.jsonl"),
  };
}

async function writeGrok(
  path: string,
  cwd: string,
  id: string,
  title: string,
): Promise<void> {
  await writeJson(path, {
    info: { id, cwd },
    created_at: new Date(time(0)).toISOString(),
    updated_at: new Date(time(1)).toISOString(),
    generated_title: title,
  });
}
const writeLegacy = (
  path: string,
  id: string,
  title: string,
  extra: object = {},
) =>
  writeJson(path, {
    id,
    title,
    time: { created: time(0), updated: time(1) },
    ...extra,
  });
async function writeCopilot(
  path: string,
  n: number,
  cwd: string,
  title: string,
): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  const events = [
    {
      type: "session.start",
      id: "start",
      data: { sessionId: copilotId(n), context: { cwd } },
    },
    { type: "user.message", id: "user", data: { content: title } },
  ];
  await writeFile(
    path,
    events.map((event) => `${JSON.stringify(event)}\n`).join(""),
  );
}

/** Fifty sessions for each store, OpenCode's in both of its own. */
async function seed(root: string) {
  const base = join(root, "stores");
  const at = stores(base);
  const project = join(root, "project");
  await mkdir(project);
  const pending: Promise<unknown>[] = [];
  for (let n = 0; n < EMPTY_PROJECTS; n++) {
    pending.push(
      mkdir(join(at.grok, encodeURIComponent(`/work/empty-${n}`)), {
        recursive: true,
      }),
      writeJson(join(at.storage, "project", `empty-${n}.json`), {
        id: `empty-${n}`,
        worktree: `/work/empty-${n}`,
      }),
    );
  }
  pending.push(
    writeJson(join(at.storage, "project", "legacy.json"), {
      id: "legacy",
      worktree: project,
    }),
  );
  for (let n = 0; n < SESSIONS; n++) {
    pending.push(
      writeGrok(
        at.grokSession(project, `grok-${n}`, "summary.json"),
        project,
        `grok-${n}`,
        `Grok ${n}`,
      ),
      writeLegacy(at.legacy(`file-${n}`), `file-${n}`, `File ${n}`),
      writeCopilot(at.copilotSession(n), n, project, `Copilot ${n}`),
    );
  }
  await Promise.all(pending);

  const db = openSqliteOrThrow(at.database);
  cleanups.push(() => db.close());
  db.exec("PRAGMA journal_mode=WAL");
  db.exec("CREATE TABLE project (id TEXT PRIMARY KEY, worktree TEXT NOT NULL)");
  db.exec(
    "CREATE TABLE session (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, parent_id TEXT, title TEXT, time_created INTEGER, time_updated INTEGER)",
  );
  db.prepare("INSERT INTO project (id, worktree) VALUES (?, ?)").run(
    "native",
    project,
  );
  const insert = db.prepare(
    "INSERT INTO session (id, project_id, title, time_created, time_updated) VALUES (?, 'native', ?, ?, ?)",
  );
  const addToDatabase = (id: string, title: string) =>
    insert.run(id, title, time(0), time(2));
  for (let n = 0; n < SESSIONS; n++) addToDatabase(`db-${n}`, `Database ${n}`);
  return { base, at, project, db, addToDatabase };
}

async function fixture(options: { linked?: boolean } = {}) {
  const root = await temporaryRoot();
  const seeded = await seed(root);
  const { base } = seeded;
  const link = async (name: string) => {
    const path = join(root, name);
    await symlink(base, path, "junction");
    return path;
  };
  // What the server is configured with. Changes are always reported below
  // `base`, the physical path, as the watcher does.
  const configured = options.linked ? await link("configured") : base;
  // Rebuilt under another name, so that a rebuild replaces nothing the
  // server's own scans have learnt.
  const mirror = await link("mirror");

  const dataDir = join(root, "data");
  const collections = new RetainedSessionCollections({
    dataDir,
    database: openTestDiscoveryDatabase(dataDir),
    adapters: createCollectionCatalogAdapters({
      scanner: { listFileCatalogProjects: async () => [] } as never,
      readerFactory: () => {
        throw new Error("unexpected file reader");
      },
      getCatalogFamilies: () => FAMILIES,
      ...stores(configured).options,
    }),
  });
  cleanups.push(() => collections.dispose());

  /** Provider work anywhere in the stores: file calls and database reads. */
  const measure = async <T>(work: () => Promise<T>) => {
    const run = vi.spyOn(getProviderSqliteWorker(), "run");
    const { result, counts } = await withFsCounters({ root: base }, work);
    const databaseCalls = run.mock.calls.length;
    run.mockRestore();
    return { result, counts, databaseCalls };
  };
  const rows = async () => (await collections.read()).rows;
  const expectParity = async () => {
    // The catalog keeps the last row a scan yields for a key.
    const rebuilt = new Map<string, SessionCatalogRow>();
    for (const adapter of nativeCatalogAdapters(
      FAMILIES,
      stores(mirror).options,
    )) {
      const scan = await adapter.scan({
        catalogEpoch: "rebuild",
        targetGeneration: 1,
        mode: { kind: "complete" },
        signal: new AbortController().signal,
      });
      for await (const row of scan.rows) {
        const listed: SessionCatalogRow = JSON.parse(
          JSON.stringify(row).replaceAll(
            JSON.stringify(mirror).slice(1, -1),
            JSON.stringify(configured).slice(1, -1),
          ),
        );
        rebuilt.set(sessionCatalogRowKey(listed), listed);
      }
    }
    const sorted = (list: readonly Readonly<SessionCatalogRow>[]) =>
      list
        .map((row) => ({ ...row }))
        .sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1));
    expect(sorted(await rows())).toEqual(
      sorted([...rebuilt.values()]).map((row) => expect.objectContaining(row)),
    );
  };
  /** One refresh for the reported paths, checked against a rebuild. */
  const refresh = async (...paths: string[]) => {
    for (const path of paths) collections.invalidate(path);
    const measured = await measure(() => collections.refresh());
    expect(collections.getState().refreshError).toBeUndefined();
    await expectParity();
    return measured;
  };
  const row = async (id: string) =>
    (await rows()).find((candidate) => candidate.sessionId === id);
  return { ...seeded, root, collections, measure, refresh, rows, row };
}

const NO_FS: FsCounterSnapshot = {
  open: 0,
  stat: 0,
  lstat: 0,
  readdir: 0,
  readFile: 0,
  read: 0,
  bytesRead: 0,
};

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
      const warm = await f.measure(get);
      expect(warm.counts, url).toEqual(NO_FS);
      expect(warm.databaseCalls, url).toBe(0);
    }
  });

  it("reads one changed Grok session, and hides a child its parent names", async () => {
    const f = await fixture();
    await f.refresh();
    const summary = (id: string) =>
      f.at.grokSession(f.project, id, "summary.json");
    // Its summary and its own list of subagents.
    const one = { stat: 1, readFile: 1, readdir: 1 };

    await writeGrok(summary("grok-3"), f.project, "grok-3", "Renamed");
    expect((await f.refresh(summary("grok-3"))).counts).toMatchObject(one);
    expect((await f.row("grok-3"))?.title).toBe("Renamed");

    await writeGrok(summary("grok-new"), f.project, "grok-new", "New");
    expect((await f.refresh(summary("grok-new"))).counts).toMatchObject(one);
    expect((await f.row("grok-new"))?.title).toBe("New");

    // Its transcript is no part of its row.
    const transcript = f.at.grokSession(f.project, "grok-3", "updates.jsonl");
    await writeFile(transcript, "{}\n");
    expect((await f.refresh(transcript)).counts).toEqual(NO_FS);

    await rm(join(summary("grok-4"), ".."), { recursive: true });
    expect((await f.refresh(summary("grok-4"))).counts).toMatchObject({
      stat: 1,
      readFile: 0,
      readdir: 0,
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

  it("walks the Grok store when a change can affect sessions it does not name", async () => {
    const f = await fixture();
    const parent = f.at.grokSession(f.project, "grok-0");
    const child = join(parent, "subagents", "grok-1");
    await mkdir(child, { recursive: true });
    await f.refresh();
    expect(await f.row("grok-1")).toBeUndefined();

    const expectWalk = (counts: FsCounterSnapshot) =>
      expect(counts.readdir).toBeGreaterThan(EMPTY_PROJECTS);
    // Without its parent the child is a session of its own.
    await rm(parent, { recursive: true });
    expectWalk((await f.refresh(join(parent, "summary.json"))).counts);
    expect(await f.row("grok-1")).toBeDefined();

    // Two directories claim one id, and then one of them goes.
    const twin = f.at.grokSession(f.project, "twin", "summary.json");
    await writeGrok(twin, f.project, "grok-2", "Twin");
    expectWalk((await f.refresh(twin)).counts);
    await rm(twin);
    expectWalk((await f.refresh(twin)).counts);
    expect((await f.row("grok-2"))?.title).toBe("Grok 2");

    const cwd = join(f.at.grok, encodeURIComponent(f.project));
    await rm(cwd, { recursive: true });
    expectWalk((await f.refresh(cwd)).counts);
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
    // Its own project descriptor and its own file.
    expect((await f.refresh(wal)).counts).toMatchObject({
      stat: 1,
      readFile: 2,
      readdir: 0,
    });
    expect((await f.row("file-5"))?.title).toBe("File 5");
  });

  it("reads one changed legacy OpenCode session", async () => {
    const f = await fixture();
    await f.refresh();
    const one = { stat: 1, readFile: 2, readdir: 0 };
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
    expect((await f.refresh(edited)).counts).toMatchObject({
      stat: 1,
      readFile: 1,
      readdir: 0,
    });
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

    await Promise.all([rm(summary), rm(legacy), rm(events)]);
    f.db.exec("DELETE FROM session WHERE id = 'db-1'");
    expect((await f.refresh(...paths)).counts.readdir).toBe(0);
    expect(await f.rows()).toHaveLength((SESSIONS - 1) * 4);
  });
});

describe("Tier-2 store scans", () => {
  it("walks the Grok store once for every project's reader, empty or not", async () => {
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
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    expect((await files()).counts).toMatchObject({
      stat: sessions,
      readFile: 1,
      readdir: 1 + cwdDirs + sessions,
    });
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
    for (const reader of readers) {
      const { result, counts } = await withFsCounters({ root: at.grok }, () =>
        reader.getSessionSummary("late", toUrlProjectId(cwd)),
      );
      expect(result?.title).toBe("Late");
      expect(counts.readFile).toBe(2);
      expect(counts.readdir).toBeLessThanOrEqual(1);
    }
    expect(await elsewhere.getSessionFilePath("late")).toBeNull();
    const missing = await withFsCounters({ root: at.grok }, () =>
      elsewhere.getSessionFilePath("../empty-0/late"),
    );
    expect(missing).toMatchObject({ result: null, counts: NO_FS });
  });

  it("bounds a Copilot store's concurrent reads and stops them on abort", async () => {
    const root = await temporaryRoot();
    const { at } = await seed(root);
    const locate = copilotTranscript.locateCopilotTranscript;
    let running = 0;
    let most = 0;
    let calls = 0;
    let onCall = () => {};
    vi.spyOn(copilotTranscript, "locateCopilotTranscript").mockImplementation(
      async (...args) => {
        calls += 1;
        onCall();
        most = Math.max(most, ++running);
        try {
          return await locate(...args);
        } finally {
          running -= 1;
        }
      },
    );
    const scan = async (signal: AbortSignal) => [
      ...((
        await new CopilotSessionCatalogAdapter(at.copilot).scan({
          catalogEpoch: "epoch",
          targetGeneration: 1,
          mode: { kind: "complete" },
          signal,
        })
      ).rows as SessionCatalogRow[]),
    ];
    const first = await scan(new AbortController().signal);
    expect(first).toHaveLength(SESSIONS);
    expect(await scan(new AbortController().signal)).toEqual(first);
    expect(most).toBeGreaterThan(1);
    expect(most).toBeLessThanOrEqual(MAX_CONCURRENT_READS);

    const controller = new AbortController();
    calls = 0;
    onCall = () => controller.abort(new Error("stopped"));
    await expect(scan(controller.signal)).rejects.toThrow("stopped");
    expect(calls).toBeLessThanOrEqual(MAX_CONCURRENT_READS);
    expect(running).toBe(0);
  });
});
