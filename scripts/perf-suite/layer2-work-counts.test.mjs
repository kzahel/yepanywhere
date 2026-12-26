import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import {
  measureWork,
  mergeWork,
  nativeRootMatcher,
  settleWork,
  sqlKind,
  workTotal,
} from "./layer2-work-counts.mjs";

test("a file belongs to the provider whose root holds it", () => {
  const root = path.resolve("/home/x/.pi");
  const providerOf = nativeRootMatcher({ pi: root });
  assert.equal(providerOf(path.join(root, "a.jsonl")), "pi");
  assert.equal(providerOf(root), "pi");
  assert.equal(providerOf(`${root}-other`), null);
  assert.equal(providerOf(7), null);
});

test("statements are told apart by whether they change the database", () => {
  for (const sql of [
    "INSERT INTO a VALUES (1)",
    "  -- why\n UPDATE a SET b = 1",
    "/* x */ DELETE FROM a",
    "WITH n AS (SELECT 1) INSERT INTO a SELECT * FROM n",
  ])
    assert.equal(sqlKind(sql), "write", sql);
  for (const sql of [
    "SELECT 'INSERT INTO a'",
    "WITH n AS (SELECT updated FROM a) SELECT * FROM n",
    "PRAGMA data_version",
  ])
    assert.equal(sqlKind(sql), "read", sql);
});

const work = (lanes, more = {}) => ({ lanes, requests: {}, ...more });

test("merged samples add counts and keep the longest delay", () => {
  const merged = mergeWork([
    work(
      { request: { sqlQueries: 2 } },
      {
        requests: { "GET /a": 1 },
        diagnostic: { elapsedMs: 5, cpuMs: 1, eventLoopDelayMaxMs: 9 },
      },
    ),
    work(
      { request: { sqlQueries: 3 }, background: { sqlQueries: 1 } },
      {
        requests: { "GET /a": 2 },
        diagnostic: { elapsedMs: 5, cpuMs: 1, eventLoopDelayMaxMs: 4 },
      },
    ),
  ]);
  assert.equal(workTotal(merged, "sqlQueries"), 6);
  assert.equal(workTotal(merged, "sqlQueries", ["request"]), 5);
  assert.deepEqual(merged.requests, { "GET /a": 3 });
  assert.deepEqual(merged.diagnostic, {
    elapsedMs: 10,
    cpuMs: 2,
    eventLoopDelayMaxMs: 9,
  });
});

/** A server whose successive samples are given; quiet once they run out. */
function sampled(samples) {
  return { takeWork: async () => samples.shift() ?? work({}, { inFlight: 0 }) };
}

test("late work counts for the operation, and earlier work does not", async () => {
  const samples = [
    work({ background: { nativeStats: 50 } }),
    work({}),
    work({}),
  ];
  const { result, work: measured } = await measureWork(
    sampled(samples),
    async () => {},
    async () => {
      samples.push(
        work({ request: { nativeStats: 1 } }),
        work({}, { inFlight: 1 }),
        work({ background: { nativeStats: 2 } }),
      );
      return "answer";
    },
    200,
    1_000,
  );
  assert.equal(result, "answer");
  assert.equal(workTotal(measured, "nativeStats"), 3);
});

test("work that outlives its requests is counted from the first sample", async () => {
  const samples = [
    work({ background: { sqlQueries: 7, sqlRowsScanned: 5_000 } }),
    work({ background: { nativeStats: 1 } }),
    work({ background: { sqlQueries: 2 } }),
  ];
  const settled = await settleWork(
    sampled(samples),
    async () => {},
    200,
    1_000,
  );
  assert.equal(workTotal(settled, "sqlQueries"), 9);
  assert.equal(workTotal(settled, "sqlRowsScanned"), 5_000);
  assert.equal(workTotal(settled, "nativeStats"), 1);
});

test("SQL alone keeps the server from passing for quiet", async () => {
  for (const [lane, metric] of [
    ["background", "sqlQueries"],
    ["background", "sqlWrites"],
    ["providerSqlite", "sqlQueries"],
  ]) {
    // Longer than the quiet asked for, then one pause short of it.
    const samples = [
      ...Array.from({ length: 5 }, () => work({ [lane]: { [metric]: 1 } })),
      work({}),
      work({ [lane]: { [metric]: 1 } }),
    ];
    const settled = await settleWork(
      sampled(samples),
      async () => {},
      200,
      1_000,
    );
    assert.equal(workTotal(settled, metric), 6, `${lane} ${metric}`);
    const endless = {
      takeWork: async () => work({ [lane]: { [metric]: 1 } }),
    };
    const pause = () => new Promise((resolve) => setTimeout(resolve, 1));
    await assert.rejects(settleWork(endless, pause, 200, 20), /still working/);
  }
});

test("a server that never goes quiet fails instead of being measured", async () => {
  const busy = {
    takeWork: async () => work({ background: { nativeStats: 1 } }),
  };
  await assert.rejects(
    measureWork(
      busy,
      () => new Promise((resolve) => setTimeout(resolve, 1)),
      async () => {},
      200,
      20,
    ),
    /still working/,
  );
});

test("the probe attributes work and starts a gathered herd together", async () => {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "layer2-probe-")),
  );
  const file = path.join(root, "session.jsonl");
  await writeFile(file, "0123456789");
  const script = path.join(root, "server.mjs");
  await writeFile(
    script,
    `import http from "node:http"; import { readFile } from "node:fs/promises";
     import { DatabaseSync } from "node:sqlite";
     const db = new DatabaseSync(":memory:"); let running = 0;
     http.createServer(async (request, response) => {
       running += 1;
       await readFile(process.argv[2]); db.prepare("SELECT 1 AS one").all();
       response.end(String(running));
     }).listen(0, "127.0.0.1", function () { console.log(this.address().port); });`,
  );
  const child = spawn(
    process.execPath,
    [
      "--import",
      new URL("./layer2-probe.mjs", import.meta.url).href,
      script,
      file,
    ],
    {
      env: {
        ...process.env,
        PERF_RUN_ID: "ya-perf-suite-test",
        YA_PERF_LAYER2_NATIVE_ROOTS: JSON.stringify({ claude: root }),
      },
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  try {
    const lines = createInterface({ input: child.stdout });
    const { value: port } = await lines[Symbol.asyncIterator]().next();
    const get = async (target) =>
      (
        await fetch(`http://127.0.0.1:${port}${target}`, {
          signal: AbortSignal.timeout(10_000),
        })
      ).text();
    const sample = async () =>
      JSON.parse(await get("/__ya_perf_layer2/sample"));
    await sample();
    await get("/api/one");
    const one = await sample();
    assert.equal(one.lanes.request["claude.nativeBytes"], 10);
    assert.equal(one.lanes.request.sqlQueries, 1);
    assert.deepEqual(one.requests, { "GET /api/one": 1 });
    await get("/__ya_perf_layer2/gather?count=3");
    const early = [get("/api/a"), get("/api/b")];
    const waited = await Promise.race([
      Promise.all(early).then(() => "answered"),
      new Promise((resolve) => setTimeout(resolve, 100, "held")),
    ]);
    assert.equal(waited, "held");
    // Every one had begun before the first was answered.
    assert.deepEqual(await Promise.all([...early, get("/api/c")]), [
      "4",
      "4",
      "4",
    ]);
  } finally {
    child.kill("SIGKILL");
    await rm(root, { recursive: true, force: true });
  }
});

test("the probe refuses a process no performance run is tracking", async () => {
  const child = spawn(
    process.execPath,
    [
      "--import",
      new URL("./layer2-probe.mjs", import.meta.url).href,
      "-e",
      "0",
    ],
    { env: { ...process.env, PERF_RUN_ID: "" }, stdio: "ignore" },
  );
  const code = await new Promise((resolve) => child.once("exit", resolve));
  assert.notEqual(code, 0);
});
