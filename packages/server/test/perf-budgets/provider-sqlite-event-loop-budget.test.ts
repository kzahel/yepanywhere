import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setImmediate } from "node:timers/promises";
import { BroadcastChannel } from "node:worker_threads";
import { toUrlProjectId } from "@yep-anywhere/shared";
import { afterEach, expect, it, vi } from "vitest";
import { getLogger } from "../../src/logging/logger.js";
import { SessionMetadataService } from "../../src/metadata/SessionMetadataService.js";
import { AntigravityBackground } from "../../src/sdk/providers/antigravity-background.js";
import { AntigravitySubagentTracker } from "../../src/sdk/providers/antigravity-subagent-tracker.js";
import {
  spliceAntigravityDbErrors,
  readAntigravityLatestStepError,
} from "../../src/sessions/antigravity-db-errors.js";
import { AntigravitySummariesReader } from "../../src/sessions/antigravity-summaries.js";
import { openCodexSpawnIndex } from "../../src/sessions/codex-spawn-index.js";
import { createCodexThreadChangeHints } from "../../src/sessions/codex-thread-index.js";
import { OpenCodeDbReader } from "../../src/sessions/opencode-db-reader.js";
import { DiscoverySqliteService } from "../../src/storage/discovery-sqlite.js";
import { ProviderSqliteWorkerHost } from "../../src/storage/provider-sqlite-worker-host.js";
import { openSqliteOrThrow } from "../../src/storage/sqlite.js";
import {
  CODEX_THREADS_SCHEMA,
  createCodexHome,
} from "../sessions/codex-state-fixture.js";
import { createApp } from "../setup/create-app.js";

const parent = "11111111-1111-4111-8111-111111111111";
const child = "22222222-2222-4222-8222-222222222222";
const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

// SQLite invokes hold() from the summaries view while stepping the actual
// reader query. The worker alone registers the function and blocks on it.
function barrier() {
  const channel = new BroadcastChannel(randomUUID());
  const worker = new URL(
    "../../src/storage/provider-sqlite-worker.mjs",
    import.meta.url,
  );
  const script = `
    import { DatabaseSync } from "node:sqlite";
    import { BroadcastChannel } from "node:worker_threads";
    import ${JSON.stringify(worker.href)};
    const prepare = DatabaseSync.prototype.prepare;
    const registered = new WeakSet();
    DatabaseSync.prototype.prepare = function(sql) {
      if (!registered.has(this)) {
        registered.add(this);
        this.function("hold", () => {
          const gate = new Int32Array(new SharedArrayBuffer(4));
          const channel = new BroadcastChannel(${JSON.stringify(channel.name)});
          channel.postMessage(gate);
          channel.close();
          Atomics.wait(gate, 0, 0);
          return "held";
        });
      }
      return prepare.call(this, sql);
    };
  `;
  const host = new ProviderSqliteWorkerHost({
    workerUrl: new URL(`data:text/javascript,${encodeURIComponent(script)}`),
  });
  let gate: Int32Array | undefined;
  const entered = new Promise<void>((resolve) => {
    channel.onmessage = (event) => {
      gate = event.data as Int32Array;
      resolve();
    };
  });
  const release = () => {
    if (!gate) return;
    Atomics.store(gate, 0, 1);
    Atomics.notify(gate, 0);
  };
  cleanup.push(async () => {
    release();
    channel.close();
    await host.close();
  });
  return { host, entered, release };
}

function seed(path: string, sql: string) {
  const db = openSqliteOrThrow(path);
  try {
    db.exec(sql);
  } finally {
    db.close();
  }
}

async function fixture() {
  const root = await realpath(
    await mkdtemp(join(tmpdir(), "ya-sqlite-budget-")),
  );
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const scope = join(root, "conversations");
  await mkdir(scope);
  const summariesPath = join(root, "conversation_summaries.db");
  seed(
    summariesPath,
    `
    CREATE VIEW conversation_summaries AS
      SELECT '${parent}' AS conversation_id, '[]' AS workspace_uris, hold() AS title;
  `,
  );
  const openCodePath = join(root, "opencode.db");
  seed(
    openCodePath,
    "CREATE TABLE project (id TEXT, worktree TEXT); INSERT INTO project VALUES ('p', 'worktree')",
  );
  // ERROR_MESSAGE with f24.f3.f2 = "busy".
  seed(
    join(scope, `${parent}.db`),
    `
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, metadata BLOB);
    INSERT INTO steps VALUES (7, 17, X'0811C201081A06120462757379', NULL);
  `,
  );

  const { host, entered, release } = barrier();
  const summaries = new AntigravitySummariesReader(summariesPath, {
    workerHost: host,
  });
  const openCode = new OpenCodeDbReader(openCodePath, { workerHost: host });
  cleanup.push(() => openCode.close());
  return { root, scope, host, entered, release, summaries, openCode };
}

async function retainedRoutes(root: string) {
  const dataDir = join(root, "data");
  const projectId = toUrlProjectId(root);
  const storage = new DiscoverySqliteService({ dataDir });
  cleanup.push(() => storage.close());
  const metadata = new SessionMetadataService({
    dataDir,
    database: storage.getDatabase(),
  });
  await metadata.initialize();
  const { sessionId } = metadata.creations.admit({
    requestId: "sqlite_budget_01",
    context: {
      owner: { kind: "superuser" },
      source: { kind: "request", provenance: { surface: "desktop" } },
    },
    request: {
      provider: "claude",
      projectId,
      projectPath: root,
      message: "retained prompt",
      settings: {
        permissionMode: "default",
        requestedModel: "default",
        serviceTier: null,
        thinking: null,
        effort: null,
      },
    },
  });
  const instance = createApp({
    dataDir,
    projectsDir: join(root, "empty"),
    discoverySqlite: storage,
    sessionMetadataService: metadata,
  });
  cleanup.push(async () => {
    instance.stopNotifications();
    await instance.disposeSessionReaders();
  });
  const read = async (path: string) => {
    const response = await instance.app.request(path, {
      headers: { "X-Yep-Anywhere": "true" },
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  return async () => {
    const [sidebar, detail] = await Promise.all([
      read("/api/sessions/sidebar"),
      read(`/api/projects/${projectId}/sessions/${sessionId}`),
    ]);
    expect(sidebar.rows).toContainEqual(
      expect.objectContaining({ id: sessionId }),
    );
    expect(detail.session).toMatchObject({
      id: sessionId,
      initialPrompt: "retained prompt",
    });
  };
}

it("serves retained sidebar and detail while provider reads wait in the shared FIFO", async () => {
  const f = await fixture();
  const readRoutes = await retainedRoutes(f.root);
  await readRoutes();
  const codex = createCodexHome(
    f.root,
    `${CODEX_THREADS_SCHEMA}
    CREATE TABLE thread_spawn_edges (parent_thread_id TEXT, child_thread_id TEXT);
    CREATE INDEX idx_thread_spawn_edges_parent_status ON thread_spawn_edges(parent_thread_id);
    INSERT INTO thread_spawn_edges VALUES ('a', 'b');
  `,
  );
  cleanup.push(() => codex.close());
  await mkdir(codex.sessionsDir);
  const rollout = join(codex.sessionsDir, "rollout-b.jsonl");
  await writeFile(rollout, "{}\n");
  codex.write("a", "parent.jsonl");
  const hints = createCodexThreadChangeHints(
    codex.sessionsDir,
    undefined,
    f.host,
  );
  expect(await hints.changedPaths()).toBeNull();
  codex.write("b", rollout);
  const trackerScope = join(f.root, "tracker", "conversations");
  await mkdir(trackerScope, { recursive: true });
  seed(
    join(f.root, "tracker", "conversation_summaries.db"),
    `
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, workspace_uris TEXT, parent_conversation_id TEXT, status TEXT, not_fully_idle INTEGER, last_modified_time TEXT);
    INSERT INTO conversation_summaries VALUES ('${parent}', '[]', '', 'CASCADE_RUN_STATUS_IDLE', 0, '2099-01-01 00:00:00+00:00');
    INSERT INTO conversation_summaries VALUES ('${child}', '[]', '${parent}', 'CASCADE_RUN_STATUS_RUNNING', 1, NULL);
  `,
  );
  const background = new AntigravityBackground();
  background.trackRoot();
  background.observe({ sessionUpdate: "agent_message_chunk" }, false);
  const tracker = new AntigravitySubagentTracker({
    sessionId: parent,
    storageScope: trackerScope,
    background,
    signal: new AbortController().signal,
    workerHost: f.host,
    isInTurn: () => false,
    publish: () => {},
  });
  cleanup.push(() => tracker.close());
  const held = f.summaries.readRowStrictAsync(parent);
  await f.entered;
  const delay = monitorEventLoopDelay({ resolution: 1 });
  delay.enable();
  const order: string[] = [];
  const record = <T>(name: string, job: Promise<T>) =>
    job.then((value) => {
      order.push(name);
      return value;
    });
  const orderedJobs = [
    record("opencode", f.openCode.getProjectId("worktree")),
    record(
      "spawn",
      openCodexSpawnIndex(codex.sessionsDir, "a", undefined, f.host),
    ),
    record(
      "ranges",
      spliceAntigravityDbErrors({
        scope: f.scope,
        conversationId: parent,
        request: { kind: "latest", compactions: 2 },
        window: {
          status: "known",
          messages: [],
          stepGaps: [[5, 8]],
          omittedPrefix: false,
          bytesRead: 0,
          heldPeak: 0,
        },
        readLatestWindow: async () => {
          throw new Error("Unexpected cursor lookup");
        },
        workerHost: f.host,
      }),
    ),
    record("latest", readAntigravityLatestStepError(f.scope, parent, f.host)),
  ] as const;
  // Wait for latest's async stat stamp to enqueue on the shared FIFO before
  // submitting tracker and hints, so FIFO order is deterministic.
  await vi.waitFor(() => {
    expect(f.host.getStats().pendingJobs).toBe(5);
  });
  const jobs = Promise.all([
    ...orderedJobs,
    record("tracker", tracker.reconcile({ root: true })),
    record("hints", hints.changedPaths()),
  ]);
  try {
    // Synchronous retention polls must join the in-flight refresh.
    for (let i = 0; i < 20; i++)
      void tracker.reconcile({ silent: true, root: true });
    await readRoutes();
    await vi.waitFor(() => {
      expect(f.host.getStats().pendingJobs).toBe(7);
      expect(delay.count).toBeGreaterThan(0);
    });
    await setImmediate();
    expect(order).toEqual([]);
    expect(background.hasUnsettledRoot()).toBe(true);
    // Coarse freeze guard for shared CI. Progress before release is the gate.
    expect(delay.percentile(99) / 1e6).toBeLessThan(500);
  } finally {
    delay.disable();
    f.release();
  }
  expect(await held).toMatchObject({ title: "held" });
  const [project, spawn, ranges, latest, , changed] = await jobs;
  expect(project).toBe("p");
  expect(spawn?.rows).toMatchObject([{ parentId: "a", childId: "b" }]);
  expect(await spawn?.isCurrent()).toBe(true);
  spawn?.close();
  expect(ranges).toMatchObject({
    messages: [{ uuid: `${parent}:step-7`, error: "busy" }],
  });
  expect(latest).toEqual({ step: 7, error: "busy" });
  expect(changed).toEqual([rollout]);
  expect(background.activeSubagentIds()).toEqual([child]);
  expect(background.snapshot().detachedReply?.status).toBe("settled");
  expect(order.slice(0, 4)).toEqual(["opencode", "spawn", "ranges", "latest"]);
  expect(f.host.getStats()).toMatchObject({
    pendingJobs: 0,
    workersStarted: 1,
    workersFailed: 0,
  });
});

it("recycles only the held job at 15 seconds and drains queued reads on the replacement", async () => {
  const f = await fixture();
  const warn = vi.spyOn(getLogger(), "warn").mockImplementation(() => {});
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const held = expect(f.summaries.readRowStrictAsync(parent)).rejects.toThrow(
    "worker stalled",
  );
  await f.entered;
  const project = f.openCode.getProjectId("worktree");
  const latest = readAntigravityLatestStepError(f.scope, parent, f.host);
  // readAntigravityLatestStepError stats the DB files asynchronously before
  // submitting its worker job; let that I/O settle without advancing faked
  // setTimeout timers.
  const enqueueDeadline = Date.now() + 5_000;
  while (f.host.getStats().pendingJobs < 3 && Date.now() < enqueueDeadline) {
    await setImmediate();
  }
  vi.advanceTimersByTime(14_999);
  expect(f.host.getStats()).toMatchObject({ pendingJobs: 3, workersFailed: 0 });
  vi.advanceTimersByTime(1);
  await held;
  expect(await Promise.all([project, latest])).toEqual([
    "p",
    { step: 7, error: "busy" },
  ]);
  expect(warn).toHaveBeenCalledOnce();
  expect(f.host.getStats()).toMatchObject({
    pendingJobs: 0,
    workersStarted: 2,
    workersFailed: 1,
    completedJobs: 2,
  });
});
