/**
 * The nightly built-client run: one real Chromium page over the production
 * build, used the way a person uses it, while a headless herd keeps reading
 * the same server.
 */
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { bytesToMiB, round, summarize } from "./core.mjs";
import { createDetailClient } from "./layer2-clients.mjs";
import { createLayer2Arm } from "./layer2-headless-driver.mjs";
import { herdPlan, measureCatalogBuild } from "./layer2-phases.mjs";
import { requestJson, wait } from "./process-fixture.mjs";

const CYCLE_SESSIONS = [
  "history-claude",
  "history-codex",
  "history-antigravity",
  "history-pi",
  "append-claude",
];
const TYPED = "every key stays where it was typed while updates arrive";
/** How often the open transcript grows while someone types. */
const APPEND_EVERY_KEYS = 6;

/** Keeps the server busy as other clients would, until stopped. */
function startBackgroundHerd(arm, profile) {
  const { requestMs } = profile.ceilings;
  const cursors = CYCLE_SESSIONS.map((key) =>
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
    detail.accept(await get(detail.openPath), []);
    while (!stopped) {
      await get(index % 2 ? sidebar : inbox);
      errors.push(...detail.accept(await get(detail.catchUpPath()), []));
      await wait(250);
    }
  });
  const done = Promise.all(loops).catch((error) => {
    errors.push(error.message);
  });
  return {
    async stop() {
      stopped = true;
      await done;
      return { clients: members.length, requests, errors };
    },
  };
}

const sessionLink = (page, session) =>
  page
    .locator(
      `[data-sidebar-sessions] a[href*="${encodeURIComponent(session.id)}"]`,
    )
    .first();

/** Written after a marker: a row's text runs straight on into its clock. */
const AFTER_MARKER = "arrived";

/** Rows of the visible transcript that carry this exact marker. */
const markerRows = (page, marker) =>
  page
    .locator("[data-message-render-row]:visible")
    .filter({ hasText: new RegExp(`${marker}(?![\\w-])`) });

const sessionLayers = (page) =>
  page.locator("[data-session-dom-linger]").count();

async function openAndFollow(page, session, marker, timeout) {
  const started = performance.now();
  await sessionLink(page, session).click({ timeout });
  await markerRows(page, session.marker).first().waitFor({ timeout });
  const readableMs = performance.now() - started;
  const appended = performance.now();
  await session.appendReply(marker, AFTER_MARKER);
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

/** Arrange for the next key's effect on `element` to be recorded. */
function acknowledgeNextKey(element) {
  element.addEventListener(
    "keydown",
    (event) => {
      element.acknowledged = new Promise((resolve) =>
        requestAnimationFrame(() =>
          requestAnimationFrame(() =>
            resolve({
              ms: performance.now() - event.timeStamp,
              value: element.value,
              sameFocusedInput:
                element.isConnected && document.activeElement === element,
            }),
          ),
        ),
      );
    },
    { once: true },
  );
}

/** Type one key at a time while the open transcript keeps growing. */
async function typeDuringUpdates(page, session, timeout) {
  const input = page.locator("textarea[data-composer-input]:visible");
  await input.click({ timeout });
  const editor = await input.elementHandle();
  const markers = [];
  const samples = [];
  const violations = [];
  let appends = Promise.resolve();
  for (const [index, key] of [...TYPED].entries()) {
    if (index % APPEND_EVERY_KEYS === 0) {
      const marker = `${session.key}-typing${markers.length}`;
      markers.push(marker);
      appends = appends.then(() => session.appendReply(marker, AFTER_MARKER));
    }
    await editor.evaluate(acknowledgeNextKey);
    await page.keyboard.type(key);
    const sample = await editor.evaluate((element) => element.acknowledged);
    samples.push(sample.ms);
    if (!sample.sameFocusedInput)
      violations.push(`key ${index}: the input was replaced or lost focus`);
    if (sample.value !== TYPED.slice(0, index + 1))
      violations.push(`key ${index}: the field held other text`);
  }
  await appends;
  await markerRows(page, markers.at(-1)).first().waitFor({ timeout });
  const deliveries = [];
  for (const marker of markers)
    deliveries.push(await markerRows(page, marker).count());
  const finalValue = await editor.evaluate((element) => element.value);
  await editor.dispose();
  return {
    keys: samples.length,
    violations,
    finalValueKept: finalValue === TYPED,
    updatesDuringTyping: markers.length,
    // The whole tail fits the render window, so every update is mounted.
    missedOrRepeatedUpdates: markers.filter(
      (_, index) => deliveries[index] !== 1,
    ),
    latency: {
      ...summarize(samples),
      over100Ms: samples.filter((ms) => ms >= 100).length,
    },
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
    for (const key of CYCLE_SESSIONS)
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
  evidence.cycles = [];
  for (let cycle = 0; cycle < profile.retentionCycles; cycle += 1)
    await step(`cycle ${cycle + 1}: open, append, leave`, async () => {
      const opens = {};
      for (const key of CYCLE_SESSIONS)
        opens[key] = await openAndFollow(
          page,
          selected.get(key),
          `${key}-page${cycle}`,
          timeout,
        );
      await sessionLink(page, home).click({ timeout });
      await markerRows(page, home.marker).first().waitFor({ timeout });
      evidence.cycles.push({
        opens,
        retained: await pageRetention(page, cdp),
      });
    });
  evidence.typing = await step("type while updates arrive", async () => {
    const session = selected.get("history-claude");
    await sessionLink(page, session).click({ timeout });
    await markerRows(page, session.marker).first().waitFor({ timeout });
    return typeDuringUpdates(page, session, timeout);
  });
}

export async function runBrowser(run, evidence) {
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
    const herd = startBackgroundHerd(arm, profile);
    try {
      const context = await browser.newContext({
        viewport: { width: 1280, height: 800 },
      });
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
