import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdaptorServer } from "@hono/node-server";
import {
  toUrlProjectId,
  type SessionContentSearchBatch,
} from "@yep-anywhere/shared";
import { Hono } from "hono";
import { afterEach, expect, it, vi } from "vitest";
import { createGlobalSessionsRoutes } from "../../src/routes/global-sessions.js";
import { RetainedSessionCollections } from "../../src/services/RetainedSessionCollections.js";
import type { SessionCatalogRow } from "../../src/sessions/catalog-types.js";
import type {
  IssueReadOptions,
  IssueTextBatch,
} from "../../src/sessions/issue-text-reader.js";
import { ClaudeSessionReader } from "../../src/sessions/reader.js";
import {
  closeTestDiscoveryDatabases,
  openTestDiscoveryDatabase,
} from "../utils/session-metadata-database.js";
import {
  projectForPath,
  stubProjectLookups,
  stubSessionReader,
} from "./route-fixtures.js";

/** The route's own ceiling on requests, and separately on unfinished reads. */
const LIMIT = 64;
const sessionId = "abandoned-search";

let directory: string;
let collections: RetainedSessionCollections;
afterEach(async () => {
  vi.restoreAllMocks();
  await collections?.dispose();
  closeTestDiscoveryDatabases();
  if (directory) await rm(directory, { recursive: true });
});

type ReadBatch = (
  id: string,
  options: IssueReadOptions,
) => Promise<IssueTextBatch>;

/** Reads that settle only when the test says so, whatever their signal does. */
function heldReads() {
  const reads: Array<{
    signal: AbortSignal;
    finish(batch: IssueTextBatch): void;
    fail(error: unknown): void;
  }> = [];
  let live = 0;
  let maxLive = 0;
  const read: ReadBatch = (_id, { signal }) => {
    maxLive = Math.max(maxLive, ++live);
    return new Promise<IssueTextBatch>((finish, fail) => {
      reads.push({ signal, finish, fail });
    }).finally(() => {
      live--;
    });
  };
  return { reads, read, maxLive: () => maxLive };
}

function batchOf(...texts: string[]): IssueTextBatch {
  return {
    messages: texts.map((text, index) => ({
      id: `turn-${index}`,
      role: "user",
      text,
    })) as IssueTextBatch["messages"],
    cursor: "reader-cursor",
    done: true,
    partial: false,
    bytesRead: 1,
  };
}

async function fixture(read: ReadBatch) {
  directory = await mkdtemp(join(tmpdir(), "content-search-cancel-"));
  const cwd = join(directory, "project");
  await mkdir(cwd);
  const timestamp = "2026-12-24T12:00:00.000Z";
  const row: SessionCatalogRow = {
    catalogFamily: "claude",
    storeKey: directory,
    sessionId,
    projectId: toUrlProjectId(cwd),
    projectPath: cwd,
    projectIdentityKey: cwd,
    updatedAt: timestamp,
    createdAt: timestamp,
    title: "Opening title",
    provider: "claude",
    fidelity: "head",
    sourceVersion: "v1",
    location: { kind: "file", path: join(directory, `${sessionId}.jsonl`) },
  };
  collections = new RetainedSessionCollections({
    dataDir: join(directory, "data"),
    database: openTestDiscoveryDatabase(join(directory, "data")),
    adapters: async () => [
      {
        catalogFamily: "claude",
        storeKey: directory,
        scan: async () => ({ sourceVersion: row.sourceVersion, rows: [row] }),
      },
    ],
  });
  await collections.refresh();
  let arrivals = 0;
  const app = new Hono().route(
    "/api/sessions",
    createGlobalSessionsRoutes({
      retainedCollections: collections,
      scanner: stubProjectLookups({
        getProject: async () => {
          arrivals++;
          return projectForPath(cwd);
        },
      }),
      readerFactory: () => stubSessionReader({ readIssueTextBatch: read }),
    }),
  );
  app.onError((error, c) => c.json({ error: error.name }, 500));
  const init = (signal?: AbortSignal): RequestInit => ({
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId, query: "needle", roles: ["user"] }),
    signal,
  });
  return {
    app,
    init,
    /** Send one search and return once it has joined or asked to start a read. */
    async post(signal?: AbortSignal) {
      const before = arrivals;
      const response = app.request(
        "/api/sessions/content-search",
        init(signal),
      );
      await vi.waitFor(() => expect(arrivals).toBe(before + 1), {
        interval: 1,
      });
      // Project lookup is the last step that waits for anything but the read.
      await new Promise(setImmediate);
      return { response };
    },
    async moveSource(version: string) {
      row.sourceVersion = version;
      await collections.refresh();
    },
  };
}

it("detaches one of two joined searches without stopping or filtering for it", async () => {
  const { reads, read } = heldReads();
  const { post } = await fixture(read);
  const leaving = new AbortController();
  const left = await post(leaving.signal);
  const stayed = await post(new AbortController().signal);
  expect(reads).toHaveLength(1);

  leaving.abort();
  // Settles while the shared read is still held.
  expect((await left.response).status).toBe(499);
  expect(reads[0]?.signal.aborted).toBe(false);

  let filtered = 0;
  const batch = batchOf("Find the needle", "unrelated");
  Object.defineProperty(batch.messages[1], "text", {
    get: () => {
      filtered++;
      return "unrelated";
    },
  });
  reads[0]?.finish(batch);
  const response = await stayed.response;
  expect(response.status).toBe(200);
  const body = (await response.json()) as SessionContentSearchBatch;
  expect(body.matches.map(({ id }) => id)).toEqual(["turn-0"]);
  expect(filtered).toBe(1);
});

it("stops the native read when every HTTP client disconnects", async () => {
  const outcomes: Array<"read" | "stopped"> = [];
  let started = 0;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => {
    open = resolve;
  });
  let ownerSignal: AbortSignal | undefined;
  const { app, init } = await fixture(async (id, options) => {
    started++;
    ownerSignal = options.signal;
    await gate;
    try {
      const batch = await new ClaudeSessionReader({
        sessionDir: directory,
      }).readIssueTextBatch(id, options);
      outcomes.push("read");
      return batch;
    } catch (error) {
      outcomes.push("stopped");
      throw error;
    }
  });
  await writeFile(
    join(directory, `${sessionId}.jsonl`),
    `${JSON.stringify({
      type: "user",
      uuid: "turn-0",
      sessionId,
      timestamp: "2026-12-24T12:00:00.000Z",
      message: { role: "user", content: "Find the needle" },
    })}\n`,
  );
  const server = createAdaptorServer({ fetch: app.fetch });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sessions/content-search`;
  try {
    const clients = [new AbortController(), new AbortController()];
    const responses = clients.map(({ signal }) => fetch(url, init(signal)));
    const settled = Promise.allSettled(responses);
    await vi.waitFor(() => expect(started).toBe(1));
    clients[0]?.abort();
    clients[1]?.abort();
    await settled;
    await vi.waitFor(() => expect(ownerSignal?.aborted).toBe(true));
    open();
    await vi.waitFor(() => expect(outcomes).toEqual(["stopped"]));
    expect(started).toBe(1);

    // The same transcript still answers a client that stays.
    const response = await fetch(url, init());
    expect(response.status).toBe(200);
    const body = (await response.json()) as SessionContentSearchBatch;
    expect(body.matches.map(({ id }) => id)).toEqual(["turn-0"]);
  } finally {
    open();
    server.close();
  }
});

it("aborts a read at its time limit while its caller still waits", async () => {
  const deadline = new AbortController();
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
    ms === 30_000 ? deadline.signal : realTimeout(ms),
  );
  const { reads, read } = heldReads();
  const { post } = await fixture(read);
  const caller = new AbortController();
  const { response } = await post(caller.signal);
  expect(reads[0]?.signal.aborted).toBe(false);
  deadline.abort(new DOMException("timed out", "TimeoutError"));
  expect(reads[0]?.signal.aborted).toBe(true);
  expect(caller.signal.aborted).toBe(false);
  reads[0]?.fail(reads[0].signal.reason);
  expect((await response).status).toBe(500);
  expect(await (await response).json()).toEqual({ error: "TimeoutError" });
});

it("gives a search that arrives during cancellation its own fenced read", async () => {
  const { reads, read } = heldReads();
  const { post, moveSource } = await fixture(read);
  const leaving = new AbortController();
  const left = await post(leaving.signal);
  leaving.abort();
  expect((await left.response).status).toBe(499);
  expect(reads[0]?.signal.aborted).toBe(true);

  const fresh = await post();
  expect(reads).toHaveLength(2);
  expect(reads[1]?.signal.aborted).toBe(false);
  // The stopped read answers late, for a source that has since moved.
  await moveSource("v2");
  const current = await post();
  expect(reads).toHaveLength(3);
  reads[0]?.finish(batchOf("abandoned needle"));
  reads[1]?.finish(batchOf("superseded needle"));
  reads[2]?.finish(batchOf("current needle"));
  expect((await fresh.response).status).toBe(409);
  const response = await current.response;
  expect(response.status).toBe(200);
  const body = (await response.json()) as SessionContentSearchBatch;
  expect(body.matches.map(({ preview }) => preview)).toEqual([
    "current needle",
  ]);
});

it("bounds unfinished reads when departed searches free their request slots", async () => {
  const { reads, read, maxLive } = heldReads();
  const { post } = await fixture(read);
  for (let index = 0; index < LIMIT; index++) {
    const leaving = new AbortController();
    const { response } = await post(leaving.signal);
    leaving.abort();
    expect((await response).status).toBe(499);
  }
  // Every request slot is free, and every read slot holds a stopping read.
  expect(reads).toHaveLength(LIMIT);
  expect(reads.every(({ signal }) => signal.aborted)).toBe(true);

  const gaveUp = new AbortController();
  const queuedThenLeft = await post(gaveUp.signal);
  gaveUp.abort();
  expect((await queuedThenLeft.response).status).toBe(499);
  const waiting = await post();
  expect(reads).toHaveLength(LIMIT);

  reads[0]?.fail(reads[0].signal.reason);
  await vi.waitFor(() => expect(reads).toHaveLength(LIMIT + 1));
  expect(reads[LIMIT]?.signal.aborted).toBe(false);
  reads[LIMIT]?.finish(batchOf("Find the needle"));
  expect((await waiting.response).status).toBe(200);
  expect(maxLive()).toBe(LIMIT);
  for (const { fail, signal } of reads) fail(signal.reason);
});
