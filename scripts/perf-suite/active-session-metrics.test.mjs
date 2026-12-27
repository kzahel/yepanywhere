import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import {
  parseDarwinSwap,
  parseServerTiming,
  targetChecks,
  observePageNetwork,
  recordRequests,
} from "./active-session-metrics.mjs";

test("Darwin swap and server timing preserve explicit missing evidence", () => {
  assert.deepEqual(
    parseDarwinSwap("total = 3072.00M used = 249.75M free = 2822.25M"),
    { total: 3072 * 1024 ** 2, free: 2822.25 * 1024 ** 2 },
  );
  assert.deepEqual(parseDarwinSwap("unavailable"), { total: null, free: null });
  assert.deepEqual(
    parseServerTiming(
      'ya-read;dur=1.25, ya-augment;dur=2;desc="messages=1", ya-total;dur=3.5',
    ),
    { "ya-read": 1.25, "ya-augment": 2, "ya-total": 3.5 },
  );
});
test("an open collection stream counts data in its arrival phase and retires request state", async () => {
  const handlers = new Map();
  let phase = "idle";
  const observed = await observePageNetwork(
    { send: async () => {}, on: (name, fn) => handlers.set(name, fn) },
    () => phase,
  );
  handlers.get("Network.responseReceived")({
    requestId: "live",
    response: { url: "http://localhost/api/activity/collections", headers: {} },
  });
  phase = "active";
  handlers.get("Network.dataReceived")({
    requestId: "live",
    dataLength: 123,
    encodedDataLength: 80,
  });
  assert.deepEqual(observed.chunks, [
    {
      phase: "active",
      route: "/api/activity/collections",
      decodedBytes: 123,
      encodedBytes: 80,
    },
  ]);
  handlers.get("Network.loadingFinished")({ requestId: "live" });
  handlers.get("Network.dataReceived")({
    requestId: "live",
    dataLength: 999,
    encodedDataLength: 999,
  });
  assert.equal(observed.chunks.length, 1);
});
test("missing phases, missing typing and host failure never pass qualification", () => {
  const empty = targetChecks({ args: {}, phases: {} }, []);
  assert.equal(empty.pass, false);
  assert.equal(empty.hostEligible, false);
  assert.ok(empty.checks.every((check) => check.status === "unmeasured"));
  assert.ok(Object.values(empty.diagnostics).every((value) => value === null));
  const summary = {
    args: {},
    host: { eligibility: { pass: true } },
    phases: {
      active: {
        server: { loopDelayMs: { p99: 51 } },
        tabs: {},
        wallS: 10,
        writeToVisibleMs: { p95: 251, missing: 1 },
        typing: {
          samples: [{ actual: "lost", expected: "typed" }],
          errors: [],
          maxMs: 101,
        },
      },
    },
  };
  const result = targetChecks(summary, [
    {
      phase: "active",
      method: "GET",
      url: "/api/projects?summaryMode=retained",
    },
  ]);
  assert.equal(result.pass, false);
  assert.equal(result.hostEligible, false);
  assert.equal(result.baselineHostEligible, true);
  for (const metric of [
    "server.loopDelayP99Ms",
    "collections.listReloads",
    "typing.maxMs",
    "typing.badPrefixes",
    "writeToVisible.missing",
  ])
    assert.equal(
      result.checks.find((check) => check.metric === metric).status,
      "miss",
    );
  assert.equal(result.complete, false);
});

function eligibleNumericExample() {
  const hostWindow = {
    summary: {
      cpuBusyFraction: 0.1,
      maximumLoadPerEffectiveCpu: 0.1,
      minimumEffectiveAvailableMemoryBytes: 16 * 1024 ** 3,
      swapUsedBytesAtStart: 0,
      swapUsedBytesAtEnd: 0,
    },
  };
  const active = {
    host: hostWindow,
    writes: 10,
    wallS: 10,
    server: {
      mainThreadMsPerWrite: 2,
      processMsPerWrite: 4,
      loopDelayMs: { p99: 10 },
    },
    tabs: { session: { taskS: 0.02, taskMsPerWrite: 2 } },
    writeToVisibleMs: { p95: 50, missing: 0 },
    typing: {
      samples: [{ expected: "a", actual: "a", ms: 20 }],
      errors: [],
      maxMs: 20,
    },
  };
  return {
    args: {},
    runtimeIdentity: { unchanged: true },
    host: {
      capacity: { cpu: { effectiveLogicalCpuCount: 4 } },
      policy: {
        minimumEffectiveAvailableMemoryMiB: 2048,
        minimumEffectiveLogicalCpuCount: 2,
        maximumBaselineCpuBusyFraction: 0.8,
        minimumIdleLogicalCpuCount: 1,
        maximumBaselineLoadPerEffectiveCpu: 2,
        maximumBaselineSwapGrowthMiB: 16,
      },
      eligibility: { pass: true },
    },
    phases: {
      active,
      idle: { host: hostWindow, server: { rssMB: 200 } },
      additionalTab: {
        host: hostWindow,
        writes: 10,
        server: { processMsPerWrite: 4.5 },
      },
      lists: { host: hostWindow, inbox: { medianMs: 3 } },
      restart: { host: hostWindow, listsCompleteMs: 500 },
      open: {
        host: hostWindow,
        firstPaintMs: 100,
        network: {
          open: {
            serverTimings: [
              { route: "/api/projects/p/sessions/s", ms: { "ya-total": 30 } },
            ],
          },
        },
      },
    },
  };
}
test("numeric subset can pass without certifying the goal; profilers and missing resource windows cannot", () => {
  const summary = eligibleNumericExample();
  const clean = targetChecks(summary, []);
  assert.equal(clean.observedGatePass, true);
  assert.equal(clean.pass, false);
  assert.equal(clean.complete, false);
  for (const flag of ["cpu-profile", "browser-profile"]) {
    summary.args = { [flag]: true };
    assert.equal(targetChecks(summary, []).observedGatePass, false);
  }
  summary.args = {};
  summary.runtimeIdentity.unchanged = false;
  assert.equal(targetChecks(summary, []).observedGatePass, false);
  summary.runtimeIdentity.unchanged = true;
  delete summary.phases.restart.host;
  assert.equal(targetChecks(summary, []).resourceWindowsPass, false);
  assert.equal(targetChecks(summary, []).observedGatePass, false);
});
test("CPU per write and idle RSS are recorded but never judged", () => {
  const summary = eligibleNumericExample();
  const { active, idle, additionalTab } = summary.phases;
  active.server.mainThreadMsPerWrite = 80;
  active.server.processMsPerWrite = 100;
  active.tabs.session = { taskS: 6, taskMsPerWrite: 60 };
  additionalTab.server.processMsPerWrite = 140;
  idle.server.rssMB = 900;
  const result = targetChecks(summary, []);
  assert.equal(result.observedGatePass, true);
  assert.deepEqual(result.diagnostics, {
    "server.mainThreadMsPerWrite": 80,
    "server.processMsPerWrite": 100,
    "additionalTab.processMsPerWriteDelta": 40,
    "tab.taskMsPerWrite": 60,
    "tab.cpuPercent": 60,
    "idle.rssMiB": 900,
  });
  const judged = new Set(result.checks.map((check) => check.metric));
  for (const metric of Object.keys(result.diagnostics))
    assert.equal(judged.has(metric), false, metric);
});
test("a list route that failed cannot hide behind the ones that answered", () => {
  const { host } = eligibleNumericExample().phases.lists;
  const answered = { medianMs: 3 };
  const checksFor = (routes) => {
    const summary = eligibleNumericExample();
    summary.phases.lists = { host, ...routes };
    const result = targetChecks(summary, []);
    return {
      pass: result.observedGatePass,
      failed: result.checks.find((c) => c.metric === "lists.failedRoutes"),
    };
  };
  assert.equal(checksFor({ inbox: answered }).pass, true);
  for (const sessions of [
    { error: "ECONNRESET" },
    { ...answered, error: "HTTP 500" },
    { medianMs: null },
  ]) {
    const { pass, failed } = checksFor({ inbox: answered, sessions });
    assert.equal(pass, false);
    assert.equal(failed.status, "miss");
    assert.equal(failed.actual, 1);
    assert.match(failed.note, /sessions/);
  }
  // A phase that timed no route at all is missing evidence, not a pass.
  assert.equal(checksFor({}).pass, false);
  assert.equal(checksFor({}).failed.status, "unmeasured");
});
test("duplicate incremental detail fetches fail the request budget despite zero list reloads", () => {
  const summary = eligibleNumericExample();
  const requests = Array.from({ length: 11 }, () => ({
    phase: "active",
    method: "GET",
    url: "/api/projects/p/sessions/s?afterMessageId=m",
  }));
  const result = targetChecks(summary, requests);
  assert.equal(
    result.checks.find((c) => c.metric === "collections.listReloads").status,
    "observed-pass",
  );
  assert.equal(
    result.checks.find((c) => c.metric === "transcript.detailFetchesPerWrite")
      .status,
    "miss",
  );
  assert.equal(result.observedGatePass, false);
});

const DETAIL_URL = "/api/projects/p/sessions/s?afterMessageId=m";
const get = (write, page = "session", phase = "active", url = DETAIL_URL) => ({
  phase,
  page,
  write,
  method: "GET",
  url,
});
function judge(requests, summary = eligibleNumericExample()) {
  const result = targetChecks(summary, requests);
  const find = (metric) => result.checks.find((c) => c.metric === metric);
  return {
    pass: result.observedGatePass,
    average: find("transcript.detailFetchesPerWrite"),
    most: find("transcript.maxDetailFetchesPerWrite"),
    lists: find("collections.listReloads"),
  };
}
test("two detail fetches after one write fail however quiet the others were", () => {
  const burst = judge([get(4), get(4)]);
  assert.equal(burst.average.actual, 0.2);
  assert.equal(burst.average.status, "observed-pass");
  assert.equal(burst.most.actual, 2);
  assert.equal(burst.most.status, "miss");
  assert.equal(burst.pass, false);
  // The budget is for each write in each tab.
  assert.equal(judge([get(4), get(5)]).pass, true);
  assert.equal(judge([get(4), get(4, "session-2")]).pass, true);
  // Partly tagged requests cannot prove the most any write caused.
  assert.equal(judge([get(4), get(undefined)]).most.status, "unmeasured");
  assert.equal(judge([get(4), get(undefined)]).pass, false);
  // Older recordings name no write and keep the average alone.
  const older = judge([get(undefined), get(undefined)]);
  assert.equal(older.most, undefined);
  assert.match(older.average.note, /average only/);
  assert.equal(older.pass, true);
});
test("the additional-tab phase is held to the same request budgets", () => {
  const extra = (write, page, url) => get(write, page, "additionalTab", url);
  // Both phases count writes from 1, and each tab may fetch once for each.
  const everyWrite = Array.from({ length: 10 }, (_, i) => i + 1);
  const clean = judge([
    ...everyWrite.map((write) => get(write)),
    ...everyWrite.flatMap((write) => [
      extra(write, "session"),
      extra(write, "session-2"),
    ]),
  ]);
  assert.equal(clean.average.actual, 1);
  assert.equal(clean.most.actual, 1);
  assert.equal(clean.pass, true);

  const burst = judge([extra(3, "session-2"), extra(3, "session-2")]);
  assert.equal(burst.average.actual, 0.2);
  assert.equal(burst.most.actual, 2);
  assert.equal(burst.pass, false);

  const reload = judge([extra(3, "session-2", "/api/inbox")]);
  assert.equal(reload.lists.actual, 1);
  assert.equal(reload.pass, false);

  const unwritten = eligibleNumericExample();
  unwritten.phases.additionalTab.writes = 0;
  assert.equal(judge([], unwritten).most.status, "unmeasured");
});
test("an aborted or unfinished duplicate still counts against its write", async () => {
  const tab = new EventEmitter();
  const requests = [];
  const now = { phase: "active", write: 4 };
  recordRequests(tab, requests, {
    page: "session",
    base: "http://localhost:1",
    started: () => ({ ...now }),
  });
  const start = (url = DETAIL_URL) => {
    const request = {
      url: () => `http://localhost:1${url}`,
      method: () => "GET",
      timing: () => ({ responseEnd: 7 }),
      sizes: async () => ({ responseBodySize: 12 }),
      failure: () => ({ errorText: "net::ERR_ABORTED" }),
    };
    tab.emit("request", request);
    return request;
  };
  const aborted = start();
  const answered = start();
  start("/assets/index.js");
  // A request keeps the write it started after, however late it ends.
  now.write = 5;
  tab.emit("requestfailed", aborted);
  tab.emit("requestfinished", answered);
  await Promise.resolve();
  assert.deepEqual(
    requests.map(({ write, outcome, url }) => ({ write, outcome, url })),
    [
      { write: 4, outcome: "failed", url: DETAIL_URL },
      { write: 4, outcome: "finished", url: DETAIL_URL },
    ],
  );
  assert.equal(requests[0].error, "net::ERR_ABORTED");
  assert.deepEqual([requests[1].ms, requests[1].bytes], [7, 12]);
  assert.equal(judge(requests).most.actual, 2);
  assert.equal(judge(requests).pass, false);

  start();
  start();
  assert.equal(requests.at(-1).outcome, "pending");
  assert.equal(judge(requests.slice(2)).most.actual, 2);
});

test("runtime identity follows the server's shared workspace link and detects changed runtime bytes", async () => {
  const { mkdtemp, mkdir, writeFile, symlink, rm, realpath } = await import(
    "node:fs/promises"
  );
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { runtimeIdentity } = await import("./active-session-build.mjs");
  const root = await mkdtemp(join(tmpdir(), "active-session-build-"));
  try {
    const server = join(root, "server/dist"),
      client = join(root, "client"),
      shared = join(root, "workspace/shared");
    await Promise.all([
      mkdir(server, { recursive: true }),
      mkdir(client),
      mkdir(join(shared, "dist"), { recursive: true }),
      mkdir(join(root, "server/node_modules/@yep-anywhere"), {
        recursive: true,
      }),
    ]);
    await writeFile(join(server, "index.js"), "import '@yep-anywhere/shared';");
    await writeFile(join(client, "index.html"), "client");
    await writeFile(
      join(shared, "package.json"),
      JSON.stringify({
        name: "@yep-anywhere/shared",
        type: "module",
        exports: { import: "./dist/index.js" },
      }),
    );
    await writeFile(join(shared, "dist/index.js"), "export const value = 1;");
    await symlink(
      shared,
      join(root, "server/node_modules/@yep-anywhere/shared"),
      "junction",
    );
    const before = runtimeIdentity(server, client);
    assert.equal(before.shared.root, await realpath(join(shared, "dist")));
    await writeFile(join(shared, "dist/index.js"), "export const value = 2;");
    const after = runtimeIdentity(server, client);
    assert.notEqual(before.shared.sha256, after.shared.sha256);
    assert.deepEqual(before.server, after.server);
    assert.deepEqual(before.client, after.client);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
