import assert from "node:assert/strict";
import test from "node:test";
import { readJson } from "./core.mjs";
import {
  evaluateBrowser,
  evaluateHeadless,
  nightlyVerdict,
} from "./layer2-evaluation.mjs";
import { LAYER2_PROVIDERS, TIER1_PROVIDERS } from "./layer2-native-stores.mjs";
import { resolveNightlyProfile } from "./layer2-run.mjs";

const config = await readJson(new URL("./config.json", import.meta.url));
const { allowances } = config.layer2;
const headless = resolveNightlyProfile(
  config,
  "nightly-headless",
  "nightly-scale",
);
const browser = resolveNightlyProfile(
  config,
  "nightly-browser",
  "nightly-browser",
);
const MIB = 1024 * 1024;

/** `count` separate copies, so a test can change one. */
const repeat = (count, value) =>
  Array.from({ length: count }, () => structuredClone(value));

const work = (request = {}, background = {}) => ({
  lanes: { request, background },
  requests: {},
});
const everyProvider = (value) =>
  Object.fromEntries(LAYER2_PROVIDERS.map((p) => [p, value(p)]));

function populationArm(population) {
  return {
    population,
    expectedSessions: population + 26,
    selectedDigest: "same",
    build: { listed: population + 26, work: work({ nativeOpens: population }) },
    pages: Object.fromEntries(
      ["sidebar", "inbox", "sessions"].map((name) => [
        name,
        { selected: 26, work: work({ sqlQueries: 20 }) },
      ]),
    ),
    details: Object.fromEntries([
      ...LAYER2_PROVIDERS.map((p) => [
        `detail-${p}`,
        { markers: 1, work: work({ nativeBytes: MIB, nativeOpens: 2 }) },
      ]),
      ...longOpens(),
    ]),
    updates: {
      violations: [],
      changes: everyProvider(() => ({ work: work({ sqlWrites: 4 }) })),
    },
  };
}

const longOpens = () =>
  TIER1_PROVIDERS.map((p) => [
    `history-${p}`,
    {
      markers: 1,
      historyBytes: 101 * MIB,
      work: work({ nativeBytes: MIB, nativeOpens: 4 }),
    },
  ]);

/** What a sound run on a slow, unsuitable runner leaves behind. */
function soundHeadless() {
  const restart = {
    violations: [],
    usableMs: Object.fromEntries(
      ["sidebar", "inbox", "detail"].map((kind) => [kind, { last: 20_000 }]),
    ),
    work: work({ nativeBytes: 2 * MIB }),
    backgroundWork: work({}, { nativeStats: 300, sqlQueries: 80 }),
  };
  const evicted = {
    sourceBytes: MIB,
    newestBytes: 0,
    oldestBytes: MIB,
    oldestAgainBytes: 0,
  };
  const cycle = {
    eviction: { claude: { ...evicted }, codex: { ...evicted } },
    claudeTranscriptBytes: MIB,
    codexEntryBytes: MIB,
    markdownAugmentBytes: MIB,
    catalogBytes: MIB,
    heapUsedBytes: 90 * MIB,
  };
  return {
    arms: { small: populationArm(1_000), large: populationArm(10_000) },
    restart: {
      solo: structuredClone(restart),
      herd: {
        ...structuredClone(restart),
        clients: headless.clients,
        requests: headless.clients * 3,
      },
      coldHistory: Object.fromEntries(longOpens()),
      pageHerd: {
        clients: headless.clients,
        distinctAnswers: [1, 1],
        soloWork: work({ sqlQueries: 49, sqlRowsRead: 513 }),
        work: work({ sqlQueries: 87, sqlRowsRead: 1_026 }),
      },
      follow: {
        violations: [],
        listedMs: Array(headless.clients).fill(900),
        soloCatchUpWork: work({ nativeBytes: MIB }),
        catchUpWork: work({ nativeBytes: MIB }),
      },
    },
    slowStorage: {
      heldOperations: ["antigravity.readRow"],
      expired: false,
      stillHeld: true,
      heldRequest: { ok: true, beforeRelease: false, drainMs: 700 },
      independent: [
        "version",
        "sidebar",
        "inbox",
        "sessions",
        "detail-claude",
        "detail-pi",
        "detail-copilot",
      ].map((name) => ({ name, beforeRelease: true })),
      queuedUpdate: {
        pendingJobs: 2,
        readsWhileHeld: [],
        visibleBeforeRelease: false,
        drainMs: 900,
      },
      violations: [],
      worker: { workersFailed: 0 },
    },
    retention: {
      budgets: { claudeTranscriptBytes: 3 * MIB },
      cycles: repeat(headless.retentionCycles, cycle),
      violations: [],
    },
  };
}

const failuresOf = (checks) =>
  checks.filter(({ pass }) => !pass).map(({ name }) => name);
const judge = (change) => {
  const evidence = soundHeadless();
  change?.(evidence);
  return failuresOf(evaluateHeadless(evidence, headless, allowances));
};

test("sound evidence passes every headless check", () => {
  assert.deepEqual(judge(), []);
});

test("each kind of regression fails the check that names it", () => {
  const large = (e) => e.arms.large;
  const cases = {
    "population.page.sidebar.nativeStats.zero": (e) => {
      large(e).pages.sidebar.work = work({ sqlQueries: 20, nativeStats: 1 });
    },
    "population.page.inbox.sqlQueries": (e) => {
      large(e).pages.inbox.work = work({ sqlQueries: 200 });
    },
    "population.detail.codex.nativeBytes": (e) => {
      large(e).details["detail-codex"].work = work({ nativeBytes: 9 * MIB });
    },
    "population.change.claude.sqlWrites": (e) => {
      large(e).updates.changes.claude.work = work({ sqlWrites: 1_000 });
    },
    "population.10000.listed": (e) => {
      large(e).build.listed -= 1;
    },
    "history.warm.pi.nativeBytes": (e) => {
      e.arms.small.details["history-pi"].work = work({
        nativeBytes: 100 * MIB,
      });
    },
    "history.coldProcess.claude.marker": (e) => {
      e.restart.coldHistory["history-claude"].markers = 2;
    },
    "restart.herd.updates": (e) => {
      e.restart.herd.violations = ["append-pi delivered x 0 times"];
    },
    "population.build.nativeStatsPerSession": (e) => {
      // One sweep more than the smaller build is allowed, two are not.
      const { build, expectedSessions } = large(e);
      build.work = work({ nativeStats: ((2 * 18) / 7) * expectedSessions });
    },
    "restart.herd.startCost.nativeBytes": (e) => {
      e.restart.herd.work = work({ nativeBytes: 20 * 2 * MIB });
    },
    "restart.herd.cost.sqlQueries": (e) => {
      // The cold start's own reads, made once for each client.
      e.restart.solo.work = work({ sqlQueries: 314 });
      e.restart.herd.work = work({ sqlQueries: 20 * 314 });
    },
    "restart.herd.backgroundCost.sqlQueries": (e) => {
      e.restart.herd.backgroundWork = work({}, { sqlQueries: 20 * 1_435 });
    },
    "restart.herd.startCost.sqlRowsScanned": (e) => {
      // One walk of the catalog for each client, not a few for the start.
      e.restart.herd.backgroundWork = work({}, { sqlRowsScanned: 20 * 10_026 });
    },
    "restart.follow.catchUpCost.sqlQueries": (e) => {
      e.restart.follow.catchUpWork = work({ sqlQueries: 20 * 27 });
    },
    "population.page.sessions.sqlRowsScanned": (e) => {
      // One row returned from a walk of the whole table.
      large(e).pages.sessions.work = work({
        sqlQueries: 20,
        sqlRowsRead: 1,
        sqlFullScans: 1,
        sqlRowsScanned: 10_026,
      });
    },
    "restart.herd.detailUsableMs": (e) => {
      e.restart.herd.usableMs.detail.last = 60_001;
    },
    "pageHerd.cost.sqlQueries": (e) => {
      e.restart.pageHerd.work = work({ sqlQueries: 20 * 49 });
    },
    "slowStorage.independentRequestsWaited": (e) => {
      e.slowStorage.independent[1].beforeRelease = false;
    },
    "slowStorage.queuedUpdate.drainMs": (e) => {
      e.slowStorage.queuedUpdate.drainMs = 5_001;
    },
    "slowStorage.queuedUpdate.visibleBeforeRelease": (e) => {
      e.slowStorage.queuedUpdate.visibleBeforeRelease = true;
    },
    "slowStorage.queuedUpdate.readsWhileHeld": (e) => {
      e.slowStorage.queuedUpdate.readsWhileHeld = ["op.antigravity.readRow"];
    },
    "slowStorage.queuedUpdate.pendingJobs": (e) => {
      e.slowStorage.queuedUpdate.pendingJobs = 1;
    },
    "retention.heapUsedBytes.flat": (e) => {
      e.retention.cycles.at(-1).heapUsedBytes = 200 * MIB;
    },
    "retention.cycle2.codex.oldestEvicted": (e) => {
      e.retention.cycles[2].eviction.codex.oldestBytes = 0;
    },
    "retention.cycle0.claude.newestKept": (e) => {
      e.retention.cycles[0].eviction.claude.newestBytes = MIB;
    },
  };
  for (const [name, change] of Object.entries(cases))
    assert.ok(judge(change).includes(name), name);
});

test("a time measured backwards is no proof of draining", () => {
  for (const held of ["heldRequest", "queuedUpdate"])
    assert.equal(
      judge((e) => {
        e.slowStorage[held].drainMs = -1;
      }).length,
      1,
      held,
    );
});

test("a simultaneous herd that stops sharing its reads fails", () => {
  const judgeHerd = (sqlQueries, sqlRowsRead = 1_026) =>
    judge((e) => {
      e.restart.pageHerd.work = work({ sqlQueries, sqlRowsRead });
    });
  const requests = headless.clients * 2;
  assert.deepEqual(judgeHerd(87), []);
  // Shared, but for one query more from each request, or only each client.
  assert.deepEqual(judgeHerd(87 + requests), ["pageHerd.cost.sqlQueries"]);
  assert.deepEqual(judgeHerd(87 + headless.clients), [
    "pageHerd.cost.sqlQueries",
  ]);
  // Every client for itself.
  assert.deepEqual(judgeHerd(headless.clients * 49, headless.clients * 513), [
    "pageHerd.cost.sqlQueries",
    "pageHerd.cost.sqlRowsRead",
  ]);
});

test("known per-session work is allowed only for the provider that has it", () => {
  const added = 9_000 / LAYER2_PROVIDERS.length;
  const walk = (provider) => (e) => {
    e.arms.large.details[`detail-${provider}`].work = work({
      nativeBytes: MIB,
      nativeOpens: 2,
      nativeStats: added,
    });
  };
  assert.deepEqual(judge(walk("pi")), []);
  assert.deepEqual(judge(walk("claude")), [
    "population.detail.claude.nativeStats",
  ]);
});

test("a phase that left no evidence fails", () => {
  for (const [phase, drop] of Object.entries({
    population: (e) => {
      delete e.arms.large;
    },
    restart: (e) => {
      delete e.restart;
    },
    slowStorage: (e) => {
      delete e.slowStorage;
    },
    retention: (e) => {
      delete e.retention;
    },
  }))
    assert.ok(
      judge(drop).some((name) => name.startsWith(phase)),
      phase,
    );
  assert.ok(evaluateHeadless({}, headless, allowances).length > 100);
  assert.ok(failuresOf(evaluateBrowser({}, browser)).length > 5);
});

test("an unsuitable runner excuses no failure and fails no sound run", () => {
  const sound = [{ name: "a", pass: true }];
  const broken = [...sound, { name: "b", pass: false }];
  const swept = [{ pass: true }];
  for (const eligible of [true, false]) {
    const hostEligibility = { pass: eligible };
    const judged = (overrides) =>
      nightlyVerdict({
        checks: sound,
        cleanup: swept,
        error: null,
        hostEligibility,
        ...overrides,
      });
    assert.equal(judged({}).pass, true);
    assert.equal(
      judged({}).timingGrade,
      eligible ? "comparable" : "diagnostic",
    );
    assert.equal(judged({ checks: broken }).pass, false);
    assert.equal(judged({ checks: [] }).pass, false);
    assert.equal(judged({ error: new Error("hung") }).pass, false);
    assert.equal(judged({ cleanup: [{ pass: false }] }).pass, false);
    assert.equal(judged({ cleanup: [] }).pass, false);
  }
});

function soundBrowser() {
  const retained = {
    domNodes: 2_500,
    eventListeners: 300,
    sessionLayers: 3,
    heapUsedMiB: 40,
  };
  const opens = {
    "append-pi": { markerRows: 1, mountedRows: 90, parkedLayers: 1 },
  };
  const window = {
    loadedTurns: 25,
    opened: { windowed: false, turns: 20 },
    windowed: { windowed: true, entries: 5, turns: 3 },
    trimmed: { windowed: false, turns: 20 },
  };
  const cycle = {
    opens,
    windows: {
      "window-claude": structuredClone(window),
      "window-codex": structuredClone(window),
    },
    cache: { newest: "cached", oldest: "whole" },
    retained,
  };
  return {
    sidebar: {
      first: { usableMs: 900, rows: 30 },
      reload: { usableMs: 400, rows: 30 },
    },
    cycles: repeat(browser.retentionCycles, cycle),
    typing: {
      violations: [],
      finalValueKept: true,
      missedOrRepeatedUpdates: [],
      updatesRenderedWhileTyping: 18,
      controlledStall: { stallMs: 400, keyMs: 360 },
      latency: { maxMs: 240 },
    },
    pageErrors: [],
    herd: { errors: [], clients: browser.clients - 1, requests: 500 },
  };
}

test("browser evidence fails on lost keys, missed updates and growth", () => {
  const judgeBrowser = (change) => {
    const evidence = soundBrowser();
    change?.(evidence);
    return failuresOf(evaluateBrowser(evidence, browser));
  };
  assert.deepEqual(judgeBrowser(), []);
  for (const [name, change] of Object.entries({
    "browser.typing.input": (e) => {
      e.typing.violations = ["lost focus at 3"];
    },
    "browser.typing.updates": (e) => {
      e.typing.missedOrRepeatedUpdates = ["typed-4: 0"];
    },
    // Every update came, but only once the last key had been typed.
    "browser.typing.updatesRenderedWhileTyping": (e) => {
      e.typing.updatesRenderedWhileTyping = 0;
    },
    "browser.typing.controlledStallSeen": (e) => {
      e.typing.controlledStall.keyMs = 12;
    },
    "browser.cycle1.window-codex.windowed": (e) => {
      e.cycles[1].windows["window-codex"].windowed.windowed = false;
    },
    "browser.cycle1.window-codex.mountedTurns": (e) => {
      e.cycles[1].windows["window-codex"].windowed.turns = 25;
    },
    "browser.cycle3.window-claude.keptTurns": (e) => {
      e.cycles[3].windows["window-claude"].trimmed.turns = 31;
    },
    "browser.cycle2.cache.newest": (e) => {
      e.cycles[2].cache.newest = "whole";
    },
    "browser.cycle2.cache.oldest": (e) => {
      e.cycles[2].cache.oldest = "cached";
    },
    "browser.cycle2.append-pi.update": (e) => {
      e.cycles[2].opens["append-pi"].markerRows = 2;
    },
    "browser.cycle0.append-pi.mountedRows": (e) => {
      e.cycles[0].opens["append-pi"].mountedRows = 97;
    },
    "browser.retention.domNodes.flat": (e) => {
      e.cycles.at(-1).retained.domNodes = 9_000;
    },
  }))
    assert.deepEqual(judgeBrowser(change), [name]);
});
