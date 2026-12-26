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
import { expect, vi } from "vitest";
import { RetainedSessionCollections } from "../../../src/services/RetainedSessionCollections.js";
import { createCollectionCatalogAdapters } from "../../../src/sessions/catalog-adapters/collection-catalog-adapters.js";
import {
  nativeCatalogAdapters,
  type NativeCatalogOptions,
} from "../../../src/sessions/catalog-adapters/native-catalog-registry.js";
import {
  type NativeSessionCatalogAdapter,
  type SessionCatalogRow,
  sessionCatalogRowKey,
} from "../../../src/sessions/catalog-types.js";
import {
  closeProviderSqliteWorker,
  getProviderSqliteWorker,
} from "../../../src/storage/provider-sqlite-worker-host.js";
import { openSqliteOrThrow } from "../../../src/storage/sqlite.js";
import { EventBus } from "../../../src/watcher/index.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../../utils/session-metadata-database.js";
import { type FsCounterSnapshot, withFsCounters } from "./fs-counter.js";

export const SESSIONS = 50;
export const EMPTY_PROJECTS = 20;
export const FAMILIES = ["grok", "opencode", "copilot"] as const;

/** Work to undo, last first, by `cleanupTier2Stores`. */
export const cleanups: Array<() => unknown> = [];
export async function cleanupTier2Stores(): Promise<void> {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}

export async function temporaryRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ya-tier2-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // Runs first: SQLite files must be closed before their folder is removed.
  cleanups.push(closeProviderSqliteWorker);
  cleanups.push(closeTestDiscoveryDatabases);
  return root;
}

export async function writeJson(path: string, value: unknown): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  await writeFile(path, JSON.stringify(value));
}
export const time = (n: number) => Date.UTC(2026, 10, 1) + n * 60_000;
export const copilotId = (n: number) =>
  `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** The three Tier-2 stores below `base`, whatever path names it. */
export function stores(base: string) {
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

export async function writeGrok(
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
export const writeLegacy = (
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
export async function writeCopilot(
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

/** As many sessions for each store, OpenCode's in both of its own. */
export async function seed(root: string, sessions = SESSIONS) {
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
  for (let n = 0; n < sessions; n++) {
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
  let databaseOpen = true;
  const closeDatabase = () => {
    if (databaseOpen) db.close();
    databaseOpen = false;
  };
  cleanups.push(closeDatabase);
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
  for (let n = 0; n < sessions; n++) addToDatabase(`db-${n}`, `Database ${n}`);
  return { base, at, project, db, addToDatabase, closeDatabase };
}

export async function fixture(
  options: { linked?: boolean; sessions?: number } = {},
) {
  const root = await temporaryRoot();
  const seeded = await seed(root, options.sessions);
  const { base } = seeded;
  const link = async (name: string) => {
    const path = join(root, name);
    await symlink(base, path, "junction");
    return path;
  };
  // What the server is configured with. Changes are always reported below
  // `base`, the physical path, as the watcher does.
  const configured = options.linked ? await link("configured") : base;
  /** The same stores by another name. */
  const mirror = await link("mirror");

  /** What each adapter's scans told the catalog, since last cleared. */
  const emitted: { rows: number; removed: number; partial: boolean }[] = [];
  const bus = new EventBus();
  /** A catalog over these stores, with an owner of its own. */
  const catalogOwner = (name: string, overrides: NativeCatalogOptions = {}) => {
    const dataDir = join(root, name);
    const create = createCollectionCatalogAdapters({
      scanner: { listFileCatalogProjects: async () => [] } as never,
      readerFactory: () => {
        throw new Error("unexpected file reader");
      },
      getCatalogFamilies: () => FAMILIES,
      ...stores(configured).options,
      ...overrides,
    });
    const observed = async (...args: Parameters<typeof create>) => {
      const plan = await create(...args);
      const adapters = (Array.isArray(plan) ? plan : plan.adapters).map(
        (adapter): NativeSessionCatalogAdapter => ({
          catalogFamily: adapter.catalogFamily,
          storeKey: adapter.storeKey,
          scan: async (context) => {
            const scan = await adapter.scan(context);
            const rows = [...(scan.rows as Iterable<SessionCatalogRow>)];
            emitted.push({
              rows: rows.length,
              removed: scan.removed?.length ?? 0,
              partial: scan.partial === true,
            });
            return { ...scan, rows };
          },
        }),
      );
      return Array.isArray(plan) ? adapters : { ...plan, adapters };
    };
    const owner = new RetainedSessionCollections({
      dataDir,
      database: openTestDiscoveryDatabase(dataDir),
      eventBus: bus,
      adapters: Object.assign(observed, {
        scoped: create.scoped,
        dispose: create.dispose,
      }),
    });
    cleanups.push(() => owner.dispose());
    return owner;
  };
  const collections = catalogOwner("data");

  /** Provider work anywhere in the stores: file calls and database reads. */
  const measure = async <T>(work: () => Promise<T>) => {
    const run = vi.spyOn(getProviderSqliteWorker(), "run");
    const { result, counts } = await withFsCounters({ root: base }, work);
    const databaseCalls = run.mock.calls.length;
    run.mockRestore();
    return { result, counts, databaseCalls };
  };
  const rows = async (owner = collections) => (await owner.read()).rows;
  /** The catalog lists what a rebuild from nothing would. */
  const expectParity = async (owner = collections) => {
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
    expect(sorted(await rows(owner))).toEqual(
      sorted([...rebuilt.values()]).map((row) => expect.objectContaining(row)),
    );
  };
  /** One refresh for the reported paths. */
  const report = async (...paths: string[]) => {
    for (const path of paths) collections.invalidate(path);
    emitted.length = 0;
    const measured = await measure(() => collections.refresh());
    expect(collections.getState().refreshError).toBeUndefined();
    return { ...measured, emitted: [...emitted] };
  };
  /** The same, checked against a rebuild. */
  const refresh = async (...paths: string[]) => {
    const measured = await report(...paths);
    await expectParity();
    return measured;
  };
  const row = async (id: string, owner = collections) =>
    (await rows(owner)).find((candidate) => candidate.sessionId === id);
  return {
    ...seeded,
    root,
    mirror: stores(mirror),
    bus,
    collections,
    catalogOwner,
    measure,
    report,
    refresh,
    expectParity,
    rows,
    row,
  };
}

export const NO_FS: FsCounterSnapshot = {
  open: 0,
  stat: 0,
  lstat: 0,
  readdir: 0,
  readFile: 0,
  read: 0,
  bytesRead: 0,
};
