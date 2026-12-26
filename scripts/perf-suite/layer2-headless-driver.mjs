/**
 * The nightly headless run: the same client work against a small and a large
 * population, then a restart, a reconnect herd, hung provider storage and
 * repeated eviction on the large one.
 */
import { copyFile, mkdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { createLayer2Fixture, planLayer2Fixture } from "./layer2-fixture.mjs";
import {
  createPhaseContext,
  measureCatalogBuild,
  measureChanges,
  measureColdHistory,
  measureDetails,
  measureHerdFollow,
  measurePageHerd,
  measurePages,
  measureRestart,
  measureRetention,
  measureSlowStorage,
  primeSelected,
  saveCursors,
} from "./layer2-phases.mjs";
import { startLayer2Server } from "./layer2-server.mjs";
import { mergeWork } from "./layer2-work-counts.mjs";
import { findPortPair } from "./process-fixture.mjs";

/** One population's stores and whichever server currently serves them. */
export async function createLayer2Arm(run, name, population) {
  const { checkout, logRoot, profile, runMarker, workRoot } = run;
  const plan = planLayer2Fixture(profile, population);
  // macOS temporary paths are links; providers record resolved ones.
  await mkdir(path.join(workRoot, name), { recursive: true });
  const root = await realpath(path.join(workRoot, name));
  const fixture = await createLayer2Fixture(root, profile, plan, Date.now());
  const port = await findPortPair(run.portBase);
  let server = null;
  const start = async (options = {}) => {
    server = await startLayer2Server({
      ...options,
      checkout,
      fixture,
      port,
      runMarker,
      startupTimeoutMs: profile.ceilings.startupMs,
      requestTimeoutMs: profile.ceilings.requestMs,
    });
    return server;
  };
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    plan,
    fixture,
    start,
    context: () => createPhaseContext({ fixture, profile, server }),
    stop: () => server?.stop(),
    async close() {
      try {
        await server?.stop();
      } finally {
        fixture.stores.close();
        await mkdir(logRoot, { recursive: true });
        await copyFile(
          path.join(root, "server.log"),
          path.join(logRoot, `${name}-server.log`),
        ).catch(() => {});
        await rm(root, { recursive: true, force: true });
      }
    },
  };
}

async function measurePopulation(arm, evidence, step) {
  await step("start", () => arm.start());
  const context = arm.context();
  Object.assign(evidence, {
    population: arm.plan.population.length,
    expectedSessions: arm.plan.population.length + arm.plan.selected.length,
    fixtureDigest: arm.plan.digest,
    selectedDigest: arm.plan.selectedDigest,
  });
  evidence.build = await step("build catalog", () =>
    measureCatalogBuild(context, evidence.expectedSessions),
  );
  evidence.prime = await step("first opens", async () => {
    const { work } = await context.measure(() => primeSelected(context));
    return { work };
  });
  evidence.pages = await step("pages", () => measurePages(context));
  evidence.details = await step("opens", () => measureDetails(context));
  evidence.updates = await step("appends", () =>
    measureChanges(context, "live"),
  );
}

async function measureRestarts(run, arm, evidence, step) {
  const { profile } = run;
  const barrierDir = path.join(arm.fixture.root, "barrier");
  await mkdir(barrierDir, { recursive: true });
  const cursors = await saveCursors(arm.context());
  const restart = async (label, herd) => {
    await arm.stop();
    const { evidence: result } = await measureRestart({
      baseUrl: arm.baseUrl,
      clients: profile.clients,
      cursors,
      herd,
      label,
      profile,
      start: () =>
        arm.start({ barrierDir, cacheBudgetMiB: profile.cacheBudgetMiB }),
    });
    const { work } = await arm.context().measure(async () => {}, 1_500);
    return { ...result, backgroundWork: work };
  };
  evidence.restart = {};
  evidence.restart.solo = await step("restart, one client", () =>
    restart("solo", false),
  );
  evidence.restart.coldHistory = await step("opens in a new process", () =>
    measureColdHistory(arm.context()),
  );
  evidence.restart.herd = await step("restart, reconnecting herd", () =>
    restart("herd", true),
  );
  evidence.restart.pageHerd = await step("simultaneous page herd", () =>
    measurePageHerd(arm.context(), profile.clients),
  );
  evidence.restart.follow = await step("herd follows appends", () =>
    measureHerdFollow(arm.context(), cursors, profile.clients),
  );
  evidence.restart.follow.soloCatchUpWork = mergeWork(
    Object.values(evidence.restart.coldHistory).map(({ work }) => work),
  );
  evidence.slowStorage = await step("slow provider storage", () =>
    measureSlowStorage(arm.context(), barrierDir),
  );
  evidence.retention = await step("retention cycles", () =>
    measureRetention(arm.context()),
  );
}

/** Fills `evidence` as it goes, so a run that fails still reports the rest. */
export async function runHeadless(run, evidence) {
  const { profile, step } = run;
  const [small, large] = profile.populations;
  evidence.arms = { small: {}, large: {} };
  for (const [name, population] of Object.entries({ small, large })) {
    const arm = await step(`${name}: write fixture`, () =>
      createLayer2Arm(run, name, population),
    );
    const armStep = (label, operation) => step(`${name}: ${label}`, operation);
    try {
      await measurePopulation(arm, evidence.arms[name], armStep);
      if (name === "large") await measureRestarts(run, arm, evidence, armStep);
    } finally {
      await arm.close();
    }
  }
}
