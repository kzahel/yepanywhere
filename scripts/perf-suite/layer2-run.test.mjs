import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs, readJson } from "./core.mjs";
import { createDetailClient } from "./layer2-clients.mjs";
import {
  distinctRequests,
  herdPlan,
  measureCatalogBuild,
} from "./layer2-phases.mjs";
import { isNightlyDriver, resolveNightlyProfile } from "./layer2-run.mjs";
import { layer2ServerEnvironment } from "./layer2-server.mjs";
import { resolveHostEligibilityPolicy } from "./ratchet-evaluation.mjs";

const config = await readJson(new URL("./config.json", import.meta.url));

test("every configured nightly scenario suits its driver", () => {
  for (const [driver, scenario] of [
    ["nightly-headless", "nightly-scale"],
    ["nightly-headless", "nightly-smoke"],
    ["nightly-browser", "nightly-browser"],
  ]) {
    assert.ok(isNightlyDriver(driver));
    resolveNightlyProfile(config, driver, scenario);
    resolveHostEligibilityPolicy(config, driver);
  }
  assert.ok(!isNightlyDriver("server"));
  const { populations, historyMiB, clients, ceilings } =
    config.layer2.scenarios["nightly-scale"];
  assert.deepEqual(
    [populations, historyMiB, clients, ceilings.startupMs, ceilings.requestMs],
    [[1_000, 10_000], [1, 100], 20, 30_000, 15_000],
  );
});

test("a scenario that could not prove its axis is refused", () => {
  const resolve = (change) =>
    resolveNightlyProfile(
      {
        layer2: {
          scenarios: {
            x: { ...config.layer2.scenarios["nightly-scale"], ...change },
          },
        },
      },
      "nightly-headless",
      "x",
    );
  resolve({});
  assert.throws(() => resolve({ populations: [1_000] }), /2 size/);
  assert.throws(() => resolve({ historyMiB: [100, 1] }), /must grow/);
  assert.throws(() => resolve({ retentionCycles: 2 }), /at least 3/);
  assert.throws(() => resolve({ pageLimit: 5_000 }), /pageLimit/);
  assert.throws(() => resolve({ seed: "" }), /seed/);
  assert.throws(
    () => resolveNightlyProfile(config, "nightly-headless", "fleet-small"),
    /Unknown nightly scenario/,
  );
});

test("the runner knows the nightly drivers and builds afresh by default", () => {
  const args = ["--checkout", ".", "--scenario", "s"];
  const nightly = [...args, "--driver", "nightly-headless"];
  assert.equal(parseArgs(nightly).build, "fresh");
  assert.equal(parseArgs([...nightly, "--build", "reuse"]).build, "reuse");
  assert.throws(() => parseArgs([...nightly, "--build", "stale"]), /--build/);
});

const environment = (overrides) =>
  layer2ServerEnvironment({
    checkout: "/checkout",
    fixture: { root: "/run", home: "/run/home", dataDir: "/run/data" },
    parent: {
      PATH: "/bin",
      HOME: "/Users/someone",
      ANTHROPIC_API_KEY: "secret",
      YEP_DATA_DIR: "/Users/someone/.yep-anywhere",
      YA_PERF_LAYER2_BARRIER: "/elsewhere",
    },
    port: 5_000,
    runMarker: "ya-perf-suite-1",
    ...overrides,
  });

test("the measured server inherits no credentials, stores or barrier", () => {
  const env = environment();
  assert.equal(env.PATH, "/bin");
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.YA_PERF_LAYER2_BARRIER, undefined);
  assert.equal(env.YEP_DATA_DIR, "/run/data");
  assert.ok(!JSON.stringify(env).includes("/Users/someone"));
  assert.equal(env.PERF_RUN_ID, "ya-perf-suite-1");
  assert.equal(
    environment({ barrierDir: "/run/barrier" }).YA_PERF_LAYER2_BARRIER,
    "/run/barrier",
  );
});

test("a catalog that completes past its ceiling fails with the time it took", async () => {
  // The poll starts inside the ceiling; only its answer can come too late.
  const build = (catalogBuildMs) =>
    measureCatalogBuild(
      {
        get: async () => {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return {
            body: {
              stats: { totalCount: 5 },
              catalog: { complete: true, refreshing: false },
            },
          };
        },
        profile: { ceilings: { catalogBuildMs, requestMs: 1_000 } },
        server: {
          spawnedAt: performance.now(),
          takeWork: async () => {
            throw new Error("build accepted");
          },
        },
      },
      5,
    );
  await assert.rejects(build(10), /5 of 5 sessions after \d+ ms.* 10 ms/);
  await assert.rejects(build(60_000), /build accepted/);
});

test("a herd mixes shared and private windows and every followed history", () => {
  const cursors = ["a", "b", "c"].map((id) =>
    createDetailClient({ id, projectPath: "/p" }),
  );
  const plan = herdPlan(20, cursors, 100);
  assert.equal(plan.length, 20);
  const distinct = distinctRequests(plan);
  assert.equal(distinct.sidebar.length, 6);
  assert.equal(distinct.inbox.length, 2);
  // The first client of each session, whose place the next phase carries on.
  assert.deepEqual(
    distinct.detail,
    plan.slice(0, 3).map(({ detail }) => detail),
  );
});
