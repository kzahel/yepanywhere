/**
 * The nightly built-client run: one real Chromium page over the production
 * build, used the way a person uses it, while a headless herd keeps reading
 * the same server.
 */
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { bytesToMiB, round } from "./core.mjs";
import {
  append,
  markerRows,
  openSession,
  sessionLayers,
  sessionLink,
  watchTranscriptRequests,
} from "./layer2-browser-page.mjs";
import { typeDuringUpdates } from "./layer2-browser-typing.mjs";
import { createDetailClient } from "./layer2-clients.mjs";
import { createLayer2Arm } from "./layer2-headless-driver.mjs";
import { herdPlan, measureCatalogBuild } from "./layer2-phases.mjs";
import { WINDOW_SESSIONS, outgrowWindow } from "./layer2-transcript-window.mjs";
import { requestJson, wait } from "./process-fixture.mjs";

const CYCLE_SESSIONS = [
  "history-claude",
  "history-codex",
  "history-antigravity",
  "history-pi",
  "append-claude",
];
/** Keeps the server busy as other clients would, until stopped. */
function startBackgroundHerd(arm, profile, appended) {
  const { requestMs } = profile.ceilings;
  const cursors = [...CYCLE_SESSIONS, ...WINDOW_SESSIONS].map((key) =>
    createDetailClient(arm.fixture.selected.get(key)),
  );
  const errors = [];
  let requests = 0;
  let stopped = false;
  const get = async (target) => {
    requests += 1;
    const url = `${arm.baseUrl}${target}`;
    return (await requestJson(url, { timeoutMs: requestMs })).body;
  };
  const members = herdPlan(profile.clients - 1, cursors, profile.pageLimit);
  const loops = members.map(async ({ sidebar, inbox, detail }, index) => {
    await wait(index * 20);
    errors.push(...detail.open(await get(detail.openPath)));
    while (!stopped) {
      await get(index % 2 ? sidebar : inbox);
      errors.push(...detail.follow(await get(detail.catchUpPath())));
      await wait(250);
    }
    // Whatever arrived after its last poll, then everything exactly once.
    errors.push(...detail.follow(await get(detail.catchUpPath())));
    const markers = appended.get(detail.session.key) ?? [];
    detail.delivered(markers).forEach((count, marker) => {
      if (count !== 1)
        errors.push(
          `${markers[marker]} reached client ${index} ${count} times`,
        );
    });
  });
  const done = Promise.all(loops).catch((error) => {
    errors.push(error.message);
  });
  return {
    async stop() {
      stopped = true;
      await done;
      return {
        clients: members.length,
        requests,
        updatesFollowed: [...appended.values()].flat().length,
        errors,
      };
    },
  };
}

async function openAndFollow(run, page, session, marker) {
  const timeout = run.profile.ceilings.requestMs;
  const started = performance.now();
  await openSession(page, session, session.marker, timeout);
  const readableMs = performance.now() - started;
  const appended = performance.now();
  await append(run, session, marker);
  await markerRows(page, marker).first().waitFor({ timeout });
  return {
    readableMs: round(readableMs, 1),
    appendVisibleMs: round(performance.now() - appended, 1),
    markerRows: await markerRows(page, marker).count(),
    mountedRows: await page.locator("[data-message-render-row]").count(),
    // Recently left sessions stay mounted, each within its own window.
    parkedLayers: Math.max(0, (await sessionLayers(page)) - 1),
  };
}

/** What the page still holds once nothing it dropped can be kept alive. */
async function pageRetention(page, cdp) {
  await cdp.send("HeapProfiler.collectGarbage");
  const { metrics } = await cdp.send("Performance.getMetrics");
  const metric = (name) => metrics.find((entry) => entry.name === name)?.value;
  return {
    domNodes: metric("Nodes"),
    eventListeners: metric("JSEventListeners"),
    heapUsedMiB: bytesToMiB(metric("JSHeapUsedSize")),
    mountedRows: await page.locator("[data-message-render-row]").count(),
    sessionLayers: await sessionLayers(page),
  };
}

async function measureSidebar(run, arm, page, target) {
  const { ceilings } = run.profile;
  const rows = page.locator(
    "[data-sidebar-sessions] [data-session-list-item]:visible",
  );
  const usable = async (load) => {
    const started = performance.now();
    await load();
    await rows.first().waitFor({ timeout: ceilings.startupMs });
    for (const key of [...CYCLE_SESSIONS, ...WINDOW_SESSIONS])
      await sessionLink(page, arm.fixture.selected.get(key)).waitFor({
        timeout: ceilings.requestMs,
      });
    return {
      usableMs: round(performance.now() - started, 1),
      rows: await rows.count(),
    };
  };
  const options = { waitUntil: "domcontentloaded" };
  return {
    first: await run.step("open the built client", () =>
      usable(() => page.goto(target, options)),
    ),
    reload: await run.step("reload it", () =>
      usable(() => page.reload(options)),
    ),
  };
}

async function drivePage(run, arm, page, evidence) {
  const { profile, step } = run;
  const { selected } = arm.fixture;
  const timeout = profile.ceilings.requestMs;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  evidence.pageErrors = [];
  page.on("pageerror", (error) => evidence.pageErrors.push(error.message));

  const home = selected.get("append-pi");
  const project = Buffer.from(home.projectPath).toString("base64url");
  evidence.sidebar = await measureSidebar(
    run,
    arm,
    page,
    `${arm.baseUrl}/projects/${project}/sessions/${home.id}`,
  );
  const transcriptSource = watchTranscriptRequests(page);
  /** Leave for another session and come back: from the cache, or anew. */
  const reopen = (session) =>
    transcriptSource(session, () =>
      openSession(page, session, session.marker, timeout),
    );
  evidence.cycles = [];
  for (let cycle = 0; cycle < profile.retentionCycles; cycle += 1)
    await step(`cycle ${cycle + 1}: open, append, leave`, async () => {
      const opens = {};
      const windows = {};
      for (const key of CYCLE_SESSIONS)
        opens[key] = await openAndFollow(
          run,
          page,
          selected.get(key),
          `${key}-page${cycle}`,
        );
      for (const key of WINDOW_SESSIONS)
        windows[key] = await outgrowWindow(
          run,
          page,
          selected.get(key),
          `c${cycle}`,
        );
      await openSession(page, home, home.marker, timeout);
      const cache = {
        newest: await reopen(selected.get(WINDOW_SESSIONS.at(-1))),
        oldest: await reopen(selected.get(CYCLE_SESSIONS[0])),
      };
      await openSession(page, home, home.marker, timeout);
      evidence.cycles.push({
        opens,
        windows,
        cache,
        retained: await pageRetention(page, cdp),
      });
    });
  evidence.typing = await step("type while updates arrive", async () => {
    const session = selected.get(WINDOW_SESSIONS[0]);
    await openSession(page, session, session.marker, timeout);
    return typeDuringUpdates(run, page, session);
  });
}

/** The page's settings: only the cache differs from what a new user has. */
const pageStorage = ({ transcriptCacheMiB }) => ({
  "yep-anywhere-session-transcript-cache-budget-mb": String(transcriptCacheMiB),
});

export async function runBrowser(options, evidence) {
  // What was appended to each session, for every client following it.
  const run = { ...options, appended: new Map() };
  const { checkout, profile, runMarker, step } = run;
  const playwright = path.join(
    checkout,
    "packages/client/node_modules/@playwright/test/index.mjs",
  );
  const { chromium } = await import(pathToFileURL(playwright).href);
  const arm = await step("write fixture", () =>
    createLayer2Arm(run, "browser", profile.populations[0]),
  );
  try {
    await step("start", () => arm.start());
    evidence.fixtureDigest = arm.plan.digest;
    evidence.build = await step("build catalog", () =>
      measureCatalogBuild(
        arm.context(),
        arm.plan.population.length + arm.plan.selected.length,
      ),
    );
    const browser = await chromium.launch({
      chromiumSandbox: true,
      env: { ...process.env, PERF_RUN_ID: runMarker },
      headless: true,
    });
    const herd = startBackgroundHerd(arm, profile, run.appended);
    try {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
      await context.addInitScript((settings) => {
        for (const [key, value] of Object.entries(settings))
          localStorage.setItem(key, value);
      }, pageStorage(profile));
      const page = await context.newPage();
      try {
        await drivePage(run, arm, page, evidence);
      } catch (error) {
        evidence.screen = await page
          .locator("main")
          .innerText()
          .then((text) => text.slice(-2_000))
          .catch(() => null);
        throw error;
      }
    } finally {
      await browser.close();
      evidence.herd = await herd.stop();
    }
  } finally {
    await arm.close();
  }
}
