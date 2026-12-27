import {
  appendFile,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_LIMITED_USER_GRANTS,
  toUrlProjectId,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import {
  type LimitedPrincipal,
  PRINCIPAL_VARIABLE,
} from "../../src/auth/principal.js";
import type { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { claudeCwdProjectDirectory } from "../../src/projects/claude-project-directory.js";
import type { ProjectScanner } from "../../src/projects/scanner.js";
import { createGlobalSessionsRoutes } from "../../src/routes/global-sessions.js";
import { createInboxRoutes } from "../../src/routes/inbox.js";
import type { InboxDeps } from "../../src/services/inbox-snapshot.js";
import type { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import { retainedSessionQuery } from "../../src/services/retained-session-query.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import * as ingestion from "../../src/sessions/transcript-ingestion.js";
import { createApp } from "../setup/create-app.js";
import { seedRetainedCollection } from "../utils/retained-query-fixture.js";
import {
  closeTestDiscoveryDatabases,
  createTestSessionMetadataService,
} from "../utils/session-metadata-database.js";
import { withFsCounters } from "./helpers/fs-counter.js";
import { createSqliteCounter } from "./helpers/sqlite-counter.js";

/**
 * A reconnect herd costs one run per wave. A shared read leaves the waiting set
 * when it starts, so a test that only queues callers behind an unrelated read
 * cannot see duplicate in-flight work. These hold the herd's own first read
 * open and let the rest arrive while it is running.
 */
const CLIENTS = 20;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function temporaryRoot(): Promise<string> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "reconnect-herd-")));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  // Runs first: SQLite files must be closed before their folder is removed.
  cleanups.push(closeTestDiscoveryDatabases);
  return root;
}
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

interface Row {
  id?: string;
  sessionId?: string;
  projectId: string;
  title?: string | null;
  customTitle?: string;
}
const ALPHA = toUrlProjectId("/fixture/alpha");
const BETA = toUrlProjectId("/fixture/beta");

async function retainedFixture() {
  const root = await temporaryRoot();
  const updatedAt = new Date(Date.now() - 60_000).toISOString();
  const metadata: SessionMetadataService =
    createTestSessionMetadataService(root);
  await metadata.initialize();
  const collections: RetainedSessionCollections = await seedRetainedCollection(
    root,
    Array.from({ length: 40 }, (_, index) => {
      const path = index % 2 ? "/fixture/beta" : "/fixture/alpha";
      return {
        catalogFamily: "claude" as const,
        storeKey: join(root, "native"),
        nativeStorageScope: join(root, "native"),
        sessionId: `session-${index}`,
        projectId: index % 2 ? BETA : ALPHA,
        projectPath: path,
        projectIdentityKey: path,
        provider: "claude" as const,
        updatedAt,
        title: `Session ${index}`,
        fidelity: "head" as const,
        sourceVersion: "v1",
        location: { kind: "provider" as const, recordId: `session-${index}` },
      };
    }),
  );
  cleanups.push(() => collections.dispose());
  cleanups.push(() => metadata.flushPendingWrites());

  let queuedSessionIds: string[] = [];
  const deps: InboxDeps = {
    retainedCollections: collections,
    sessionMetadataService: metadata,
    projectQueueService: {
      listAll: () =>
        queuedSessionIds.map((sessionId) => ({
          status: "queued",
          target: { type: "existing-session", sessionId },
        })) as ReturnType<
          NonNullable<InboxDeps["projectQueueService"]>["listAll"]
        >,
    },
    scanner: {
      listProjects: () => {
        throw new Error("a retained read entered project discovery");
      },
    } as unknown as ProjectScanner,
    readerFactory: () => {
      throw new Error("a retained read entered provider history");
    },
  };
  const app = new Hono<{ Variables: Record<string, unknown> }>();
  app.use("*", async (c, next) => {
    const projects = c.req.header("X-Test-Grants");
    if (projects !== undefined)
      c.set(PRINCIPAL_VARIABLE, {
        kind: "limited",
        username: "reader",
        switched: false,
        locked: true,
        via: "direct",
        grants: {
          ...EMPTY_LIMITED_USER_GRANTS,
          viewProjects: projects.split(","),
        },
      } satisfies LimitedPrincipal);
    await next();
  });
  app.route("/api/inbox", createInboxRoutes(deps));
  app.route("/api/sessions", createGlobalSessionsRoutes(deps));

  const get = async (url: string, grants?: string[]) => {
    const response = await app.request(url, {
      headers: grants ? { "X-Test-Grants": grants.join(",") } : {},
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  const sql = createSqliteCounter({ enabled: false });
  sql.attach(collections.queryDatabase);
  cleanups.push(() => sql.restoreAll());

  // Every synchronization passes this read exactly once, after its run has
  // left the waiting set. Holding its answer keeps one run in flight.
  const readChanges = collections.readChanges.bind(collections);
  let release: (() => void) | undefined;
  const runs = vi
    .spyOn(collections, "readChanges")
    .mockImplementation(async (...args) => {
      const changes = await readChanges(...args);
      const held = gate;
      gate = undefined;
      await held;
      return changes;
    });
  let gate: Promise<void> | undefined;
  return {
    root,
    metadata,
    deps,
    collections,
    get,
    runs,
    setQueue: (ids: string[]) => {
      queuedSessionIds = ids;
    },
    /** Start `first` and return once its run is in flight and held. */
    holdRunning: async <T>(first: () => Promise<T>) => {
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      runs.mockClear();
      const leader = first();
      await vi.waitFor(() => expect(gate).toBeUndefined());
      return { leader, release: () => release!() };
    },
    /** SQL calls made by `work`, and filesystem calls anywhere in the fixture. */
    measure: async <T>(work: () => Promise<T>) => {
      sql.reset();
      sql.setEnabled(true);
      const { result, counts } = await withFsCounters({ root }, work);
      sql.setEnabled(false);
      const { readCalls, writeCalls, writeTransactions } = sql.snapshot();
      return {
        result,
        sql: { readCalls, writeCalls, writeTransactions },
        fsCalls: Object.values(counts).reduce((sum, count) => sum + count, 0),
      };
    },
  };
}
const rowsOf = (body: Record<string, unknown>): Row[] =>
  (body.rows as Row[] | undefined) ?? [
    ...(body.active as Row[]),
    ...(body.recentActivity as Row[]),
  ];

const RETAINED_ROUTES = [
  ["Inbox", "/api/inbox?summaryMode=retained"],
  ["sidebar", "/api/sessions/sidebar"],
] as const;

it.each(RETAINED_ROUTES)(
  "answers a staggered %s herd with one run in flight and one behind it",
  async (_name, url) => {
    const f = await retainedFixture();
    await f.get(url);
    const single = await f.measure(() => f.get(url));
    expect(single.sql.readCalls).toBeGreaterThan(0);
    expect(single.fsCalls).toBe(0);

    const herd = await f.measure(async () => {
      const { leader, release } = await f.holdRunning(() => f.get(url));
      const followers = [];
      for (let client = 1; client < CLIENTS; client++) {
        followers.push(f.get(url));
        await nextTurn();
      }
      // Nobody starts a second run beside the one in flight.
      expect(f.runs).toHaveBeenCalledTimes(1);
      release();
      return Promise.all([leader, ...followers]);
    });
    expect(herd.result).toHaveLength(CLIENTS);
    for (const body of herd.result) expect(body).toEqual(herd.result[0]);
    expect(f.runs).toHaveBeenCalledTimes(2);
    expect(herd.sql).toEqual({
      readCalls: single.sql.readCalls * 2,
      writeCalls: 0,
      writeTransactions: 0,
    });
    expect(herd.fsCalls).toBe(0);

    // Nothing is retained: a client arriving later reads afresh.
    f.runs.mockClear();
    await f.get(url);
    expect(f.runs).toHaveBeenCalledTimes(1);
  },
);

it.each(RETAINED_ROUTES)(
  "never answers a %s client from a run older than a change it followed",
  async (_name, url) => {
    const f = await retainedFixture();
    await f.get(url);
    const { leader, release } = await f.holdRunning(() => f.get(url));
    const before = Array.from({ length: 9 }, () => f.get(url));
    await nextTurn();
    await f.metadata.setTitle("session-0", "Renamed during the herd");
    const after = Array.from({ length: 10 }, () => f.get(url));
    await nextTurn();
    release();

    const followers = await Promise.all([...before, ...after]);
    await leader;
    expect(f.runs).toHaveBeenCalledTimes(2);
    for (const body of followers) {
      expect(body).toEqual(followers[0]);
      expect(
        rowsOf(body).find((row) => (row.id ?? row.sessionId) === "session-0"),
      ).toMatchObject({ customTitle: "Renamed during the herd" });
    }
  },
);

it("synchronizes once for different reads that queued together", async () => {
  const f = await retainedFixture();
  const page = (limit: number) =>
    f.get(`/api/sessions?summaryMode=retained&limit=${limit}`);
  await page(1);
  const { leader, release } = await f.holdRunning(() => page(1));
  const waiting = [2, 3, 4, 5].map(page);
  await nextTurn();
  await f.metadata.setTitle("session-0", "Renamed while queued");
  const late = [6, 40].map(page);
  await nextTurn();
  release();
  await Promise.all([leader, ...waiting]);
  const [, full] = await Promise.all(late);
  // The leader's, then one that began after every other read was asked for.
  expect(f.runs).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(full)).toContain("Renamed while queued");

  // A read asked for later still synchronizes for itself.
  await page(7);
  expect(f.runs).toHaveBeenCalledTimes(3);
});

it("synchronizes again for a caller that joined after the last one began", async () => {
  const f = await retainedFixture();
  const page = (limit: number) =>
    f.get(`/api/sessions?summaryMode=retained&limit=${limit}`);
  await page(1);
  const first = await f.holdRunning(() => page(1));
  const early = page(40);
  await nextTurn();
  // Joins the waiting read while the leader's synchronization is under way.
  await f.metadata.setTitle("session-0", "Renamed after it began");
  const joined = page(40);
  await nextTurn();
  first.release();
  await Promise.all([first.leader, early]);
  expect(JSON.stringify(await joined)).toContain("Renamed after it began");
  expect(f.runs).toHaveBeenCalledTimes(2);
});

it("keeps distinct grants, queues and visibility in separate Inbox runs", async () => {
  const f = await retainedFixture();
  const url = "/api/inbox?summaryMode=retained";
  await f.get(url);
  const { leader, release } = await f.holdRunning(() => f.get(url));
  const askTwice = async (path: string, grants?: string[]) => {
    const pair = [f.get(path, grants), f.get(path, grants)];
    await nextTurn();
    return pair;
  };
  const owner = await askTwice(url);
  const alpha = await askTwice(url, [ALPHA]);
  const beta = await askTwice(url, [BETA]);
  const nothing = await askTwice(url, []);
  const hidden = await askTwice(`${url}&includeHidden=1`);
  const project = await askTwice(`${url}&projectId=${ALPHA}`);
  f.setQueue(["session-3"]);
  const queued = await askTwice(url);
  release();
  await leader;

  const projects = async (pair: Promise<Record<string, unknown>>[]) => {
    const [first, second] = await Promise.all(pair);
    expect(second).toEqual(first);
    return new Set(rowsOf(first!).map((row) => row.projectId));
  };
  expect(await projects(owner)).toEqual(new Set([ALPHA, BETA]));
  expect(await projects(alpha)).toEqual(new Set([ALPHA]));
  expect(await projects(beta)).toEqual(new Set([BETA]));
  expect(await projects(nothing)).toEqual(new Set());
  expect(await projects(hidden)).toEqual(new Set([ALPHA, BETA]));
  expect(await projects(project)).toEqual(new Set([ALPHA]));
  expect((await owner[0])!.active).toEqual([]);
  expect((await queued[0])!.active).toMatchObject([{ sessionId: "session-3" }]);
  // The held run, then one shared run for each of the seven distinct views.
  // Separate reads, one synchronization between those that waited.
  expect(f.runs).toHaveBeenCalledTimes(2);
});

it("keeps distinct grants in separate sidebar runs", async () => {
  const f = await retainedFixture();
  const url = "/api/sessions/sidebar";
  await f.get(url);
  const { leader, release } = await f.holdRunning(() => f.get(url));
  const alpha = [f.get(url, [ALPHA]), f.get(url, [ALPHA])];
  const beta = [f.get(url, [BETA]), f.get(url, [BETA])];
  await nextTurn();
  release();
  await leader;
  for (const [pair, project] of [
    [alpha, ALPHA],
    [beta, BETA],
  ] as const)
    for (const body of await Promise.all(pair))
      expect(new Set(rowsOf(body).map((row) => row.projectId))).toEqual(
        new Set([project]),
      );
  // Separate reads, one synchronization between those that waited.
  expect(f.runs).toHaveBeenCalledTimes(2);
});

it("shares an Inbox run between nearby clocks at the latest one, never distant ones", async () => {
  const f = await retainedFixture();
  const query = retainedSessionQuery(f.collections, f.deps);
  const minute = 60_000;
  const start = Math.ceil(Date.now() / minute) * minute;
  const inbox = (now: number) => query.inbox({ queueIds: [], now });
  const { leader, release } = await f.holdRunning(() => inbox(start));
  const near = [inbox(start + 5_000), inbox(start + 20_000), inbox(start)];
  const distant = inbox(start + 24 * 60 * minute);
  release();
  await leader;
  for (const result of await Promise.all(near)) {
    expect(result.now).toBe(start + 20_000);
    expect(result.sessions.length).toBeGreaterThan(0);
    // The next tier change is still ahead of the clock that chose the tiers.
    expect(result.nextTransitionAt).toBeGreaterThan(result.now);
  }
  // A day later the same rows have left every recency tier.
  expect((await distant).sessions).toEqual([]);
  // Separate reads, one synchronization between those that waited.
  expect(f.runs).toHaveBeenCalledTimes(2);
});

it("reads one transcript suffix for a session-detail catch-up herd", async () => {
  const root = await temporaryRoot();
  const cwd = join(root, "project");
  const store = join(root, "claude");
  const directory = join(store, claudeCwdProjectDirectory(cwd));
  await mkdir(directory, { recursive: true });
  await mkdir(cwd);
  const sessionId = "11111111-2222-4333-8444-555555555555";
  const file = join(directory, `${sessionId}.jsonl`);
  // Fixed-width numbers keep every row, and so every read, the same size.
  const id = (index: number) => `message-${String(index).padStart(4, "0")}`;
  const row = (index: number) =>
    `${JSON.stringify({
      type: index % 2 ? "assistant" : "user",
      uuid: id(index),
      parentUuid: index ? id(index - 1) : null,
      sessionId,
      cwd,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString(),
      message:
        index % 2
          ? {
              role: "assistant",
              model: "claude-opus-4-6",
              content: [{ type: "text", text: id(index) }],
            }
          : { role: "user", content: id(index) },
    })}\n`;
  const rows = 400;
  await writeFile(
    file,
    Array.from({ length: rows }, (_, i) => row(i)).join(""),
  );
  const metadata = createTestSessionMetadataService(join(root, "data"));
  await metadata.initialize();
  const { app, disposeSessionReaders } = createApp({
    provider: null,
    dataDir: join(root, "data"),
    projectsDir: store,
    sessionMetadataService: metadata,
  });
  cleanups.push(() => disposeSessionReaders());
  const catchUp = async (after: number, tailTurns = 5) => {
    const response = await app.request(
      `/api/projects/${toUrlProjectId(cwd)}/sessions/${sessionId}?tailTurns=${tailTurns}&afterMessageId=${id(after)}`,
      { headers: { "X-Yep-Anywhere": "true" } },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { messages: { uuid: string }[] };
    return body.messages.map((message) => message.uuid);
  };
  const herd = (after: number) =>
    withFsCounters({ root: store }, () =>
      Promise.all(Array.from({ length: CLIENTS }, () => catchUp(after))),
    );
  const everyone = (ids: string[]) =>
    Array.from({ length: CLIENTS }, () => ids);

  await catchUp(rows - 1);
  // Two appends of the same shape: one read by a single client, one by a herd.
  await appendFile(file, row(rows) + row(rows + 1));
  const single = await withFsCounters({ root: store }, () => catchUp(rows - 1));
  expect(single.result).toEqual([id(rows), id(rows + 1)]);
  await appendFile(file, row(rows + 2) + row(rows + 3));
  const appended = await herd(rows + 1);
  expect(appended.result).toEqual(everyone([id(rows + 2), id(rows + 3)]));
  expect(appended.counts.open).toBe(single.counts.open);
  expect(appended.counts.stat).toBe(single.counts.stat);
  expect(appended.counts.readdir).toBe(0);
  expect(appended.counts.bytesRead).toBeLessThan(single.counts.bytesRead * 1.2);

  // Hold one client's transcript read while the rest arrive one by one.
  await appendFile(file, row(rows + 4));
  const getSession = ClaudeSessionReader.prototype.getSession;
  let release = () => {};
  let held: Promise<void> | undefined;
  const hold = () => {
    held = new Promise<void>((resolve) => {
      release = resolve;
    });
  };
  const loadedReads = vi.fn();
  const reads = vi
    .spyOn(ClaudeSessionReader.prototype, "getSession")
    .mockImplementation(async function (this: ClaudeSessionReader, ...args) {
      const loaded = await getSession.apply(this, args);
      loadedReads();
      await held;
      return loaded;
    });
  hold();
  const staggered = [catchUp(rows + 3)];
  await vi.waitFor(() => expect(loadedReads).toHaveBeenCalledTimes(1));
  while (staggered.length < CLIENTS) {
    staggered.push(catchUp(rows + 3));
    await nextTurn();
  }
  // Nobody starts a second read beside the one in flight, and everyone who
  // arrived during it shares the one behind it.
  expect(reads).toHaveBeenCalledTimes(1);
  release();
  expect(await Promise.all(staggered)).toEqual(everyone([id(rows + 4)]));
  expect(reads).toHaveBeenCalledTimes(2);

  // Nothing is retained: the next version of the file is read afresh, once.
  await appendFile(file, row(rows + 5));
  const next = await herd(rows + 3);
  expect(next.result).toEqual(everyone([id(rows + 4), id(rows + 5)]));
  expect(reads).toHaveBeenCalledTimes(3);

  // A client told about an append asks while an older read is still held. That
  // read loaded the file before the append, so it must not answer the client.
  reads.mockClear();
  loadedReads.mockClear();
  hold();
  const before = catchUp(rows + 5);
  await vi.waitFor(() => expect(loadedReads).toHaveBeenCalledTimes(1));
  await appendFile(file, row(rows + 6));
  const after = [];
  while (after.length < CLIENTS) {
    after.push(catchUp(rows + 5));
    await nextTurn();
  }
  expect(reads).toHaveBeenCalledTimes(1);
  release();
  expect(await before).toEqual([]);
  expect(await Promise.all(after)).toEqual(everyone([id(rows + 6)]));
  expect(reads).toHaveBeenCalledTimes(2);

  // The same, held where every window of the file meets: its shared load. A
  // client with another window starts its own read, which must not take it.
  reads.mockRestore();
  hold();
  const parsed = vi.fn();
  const readTranscriptFile = ingestion.readTranscriptFile;
  const parses = vi
    .spyOn(ingestion, "readTranscriptFile")
    .mockImplementation(async (...args) => {
      const range = await readTranscriptFile(...args);
      parsed();
      await held;
      return range;
    });
  await appendFile(file, row(rows + 7));
  const leader = catchUp(rows + 6, 6);
  await vi.waitFor(() => expect(parsed).toHaveBeenCalledTimes(1));
  await appendFile(file, row(rows + 8));
  const sameWindow = [];
  const otherWindow = [];
  while (sameWindow.length < CLIENTS) {
    sameWindow.push(catchUp(rows + 6, 6));
    otherWindow.push(catchUp(rows + 6, 5));
    await nextTurn();
  }
  expect(parses).toHaveBeenCalledTimes(1);
  release();
  const both = [id(rows + 7), id(rows + 8)];
  expect((await leader)[0]).toBe(both[0]);
  expect(await Promise.all(sameWindow)).toEqual(everyone(both));
  expect(await Promise.all(otherWindow)).toEqual(everyone(both));
});
