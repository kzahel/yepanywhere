/**
 * Turns the nightly evidence into a verdict. Everything here is a fact about
 * correctness, amount of work or cleanup, so it holds on any runner. Clock
 * times fail a run only at the coarse ceilings that mean a hang; below those,
 * and for CPU and memory, they are reported and never judged.
 */
import { mergeWork, workTotal } from "./layer2-work-counts.mjs";
import { LAYER2_PROVIDERS, TIER1_PROVIDERS } from "./layer2-native-stores.mjs";
import { KEPT_TURNS, WINDOW_SESSIONS } from "./layer2-transcript-window.mjs";

const MIB = 1024 * 1024;
const WORK_METRICS = [
  "nativeBytes",
  "nativeOpens",
  "nativeStats",
  "nativeDirectoryReads",
  "sqlQueries",
  "sqlRowsRead",
  "sqlFullScans",
  "sqlRowsScanned",
  "sqlWrites",
  "providerSqliteJobs",
];
/** Growth between two measurements of the same work that means nothing. */
const RATIO = 1.2;
const SLACK = {
  nativeBytes: 64 * 1024,
  // A bounded tail is read in several opens.
  nativeOpens: 10,
  nativeStats: 40,
  // A shared store walk may fall in either measurement: one read a project.
  nativeDirectoryReads: 30,
  sqlQueries: 40,
  sqlRowsRead: 200,
  sqlFullScans: 10,
  sqlRowsScanned: 200,
  sqlWrites: 20,
  providerSqliteJobs: 6,
};
/** A herd may read a source while it is in flight, once after, and changed. */
const HERD_RUNS = 3;
/**
 * What a gathered herd may cost beyond one shared read and what each client is
 * known to add. Below one of anything per request, so sharing cannot be lost.
 */
const HERD_SLACK = {
  nativeBytes: 4 * 1024,
  nativeOpens: 2,
  nativeStats: 2,
  nativeDirectoryReads: 2,
  sqlQueries: 4,
  sqlRowsRead: 20,
  sqlFullScans: 2,
  sqlRowsScanned: 20,
  sqlWrites: 2,
  providerSqliteJobs: 2,
};
/** The most a Tier-1 open may read, however long the history is. */
const HISTORY_OPEN_BYTES = 2 * MIB;
const HEAP_GROWTH_BYTES = 32 * MIB;
/** What must answer while a provider database hangs. */
const INDEPENDENT_REQUESTS = [
  "version",
  "sidebar",
  "inbox",
  "sessions",
  "detail-claude",
  "detail-pi",
  "detail-copilot",
];

export function workMetric(work, metric) {
  return metric === "providerSqliteJobs"
    ? workTotal(work, "jobs", ["providerSqlite"])
    : workTotal(work, metric);
}

export function createChecks() {
  const hard = [];
  const add = (check) => hard.push(check);
  return {
    hard,
    /** At most `max`; a missing or non-numeric value fails. */
    atMost(name, actual, max) {
      add({
        name,
        actual: actual ?? null,
        max,
        pass: Number.isFinite(actual) && actual <= max,
      });
    },
    /** From `min` to `max`: a time measured backwards fails too. */
    between(name, actual, min, max) {
      add({
        name,
        actual: actual ?? null,
        min,
        max,
        pass: Number.isFinite(actual) && actual >= min && actual <= max,
      });
    },
    atLeast(name, actual, min) {
      add({
        name,
        actual: actual ?? null,
        min,
        pass: Number.isFinite(actual) && actual >= min,
      });
    },
    equal(name, actual, expected) {
      add({
        name,
        actual: actual ?? null,
        expected,
        pass: actual === expected,
      });
    },
    none(name, violations) {
      add({
        name,
        actual: Array.isArray(violations) ? violations.slice(0, 20) : null,
        expected: [],
        pass: Array.isArray(violations) && violations.length === 0,
      });
    },
  };
}

/**
 * The larger measurement costs no more than the smaller, but for `perSession`:
 * known work for each session `added` to this provider's store.
 */
export function checkFlat(checks, name, small, large, options = {}) {
  const { added = 0, perSession = {} } = options;
  for (const metric of WORK_METRICS)
    checks.atMost(
      `${name}.${metric}`,
      large && workMetric(large, metric),
      small
        ? Math.ceil(
            workMetric(small, metric) * RATIO +
              SLACK[metric] +
              added * (perSession[metric] ?? 0),
          )
        : Number.NaN,
    );
}

function checkPages(checks, small, large) {
  for (const name of ["sidebar", "inbox", "sessions"]) {
    const [before, after] = [small.pages?.[name], large.pages?.[name]];
    checkFlat(checks, `population.page.${name}`, before?.work, after?.work);
    for (const metric of WORK_METRICS.slice(0, 4))
      checks.equal(
        `population.page.${name}.${metric}.zero`,
        after && workMetric(after.work, metric),
        0,
      );
    checks.equal(
      `population.page.${name}.sameSelectedRows`,
      after?.selected,
      before?.selected ?? "missing",
    );
  }
}

function checkPopulation(checks, { small, large }, allowances) {
  const added = (large.population - small.population) / LAYER2_PROVIDERS.length;
  checkPages(checks, small, large);
  for (const arm of [small, large]) {
    checks.equal(
      `population.${arm.population}.listed`,
      arm.build?.listed,
      arm.expectedSessions,
    );
    checks.none(
      `population.${arm.population}.updates`,
      arm.updates?.violations,
    );
    for (const provider of LAYER2_PROVIDERS)
      checks.equal(
        `population.${arm.population}.detail.${provider}.marker`,
        arm.details?.[`detail-${provider}`]?.markers,
        1,
      );
  }
  for (const provider of LAYER2_PROVIDERS) {
    const { open, change } = allowances[provider] ?? {};
    const key = `detail-${provider}`;
    checkFlat(
      checks,
      `population.detail.${provider}`,
      small.details?.[key]?.work,
      large.details?.[key]?.work,
      { added, perSession: open },
    );
    checkFlat(
      checks,
      `population.change.${provider}`,
      small.updates?.changes?.[provider]?.work,
      large.updates?.changes?.[provider]?.work,
      { added, perSession: change },
    );
  }
  // The first index visits every session, but only once for each; Antigravity's
  // whole store is swept once more or not, as the runner's timing has it.
  const { change: sweep = {} } = allowances.antigravity ?? {};
  for (const metric of ["nativeOpens", "nativeStats", "nativeDirectoryReads"]) {
    const rate = (arm) =>
      arm.build && workMetric(arm.build.work, metric) / arm.expectedSessions;
    checks.atMost(
      `population.build.${metric}PerSession`,
      rate(large),
      (rate(small) ?? Number.NaN) * RATIO +
        0.5 +
        (sweep[metric] ?? 0) / LAYER2_PROVIDERS.length,
    );
  }
}

function checkHistory(checks, opens, name, arm, allowances, longMiB) {
  for (const provider of TIER1_PROVIDERS) {
    const short = arm.details?.[`detail-${provider}`];
    const long = opens?.[`history-${provider}`];
    const label = `history.${name}.${provider}`;
    checks.equal(`${label}.marker`, long?.markers, 1);
    checks.equal(
      `${label}.fixtureIsLong`,
      long?.historyBytes >= longMiB * MIB,
      true,
    );
    checks.atMost(
      `${label}.nativeBytes`,
      long && workMetric(long.work, "nativeBytes"),
      HISTORY_OPEN_BYTES,
    );
    const added = arm.population / LAYER2_PROVIDERS.length;
    for (const metric of WORK_METRICS.slice(1))
      checks.atMost(
        `${label}.${metric}`,
        long && workMetric(long.work, metric),
        short
          ? Math.ceil(
              workMetric(short.work, metric) * RATIO +
                SLACK[metric] +
                added * (allowances[provider]?.open?.[metric] ?? 0),
            )
          : Number.NaN,
      );
  }
}

const HERD_SOURCE_METRICS = [
  "nativeBytes",
  "nativeOpens",
  "providerSqliteJobs",
];
const HERD_SQL_METRICS = [
  "sqlQueries",
  "sqlRowsRead",
  "sqlFullScans",
  "sqlRowsScanned",
  "sqlWrites",
];

/** Many clients cost a few runs of what one client costs, not one run each. */
function checkHerdCost(checks, name, solo, herd, options) {
  const { extra = () => 0, metrics, runs, slack = SLACK } = options;
  for (const metric of metrics)
    checks.atMost(
      `${name}.${metric}`,
      herd && workMetric(herd, metric),
      solo
        ? Math.ceil(
            workMetric(solo, metric) * runs + slack[metric] + extra(metric),
          )
        : Number.NaN,
    );
}

/** All a restart cost: until its clients were usable, and until it was quiet. */
const restartWork = (run) =>
  run?.work && run.backgroundWork
    ? mergeWork([run.work, run.backgroundWork])
    : null;

/** What starting may cost for each session listed, however many clients ask. */
function checkStartCost(checks, name, work, sessions, allowance) {
  for (const [metric, { fixed, perSession }] of Object.entries(allowance))
    checks.atMost(
      `restart.${name}.startCost.${metric}`,
      work && workMetric(work, metric),
      fixed + perSession * sessions,
    );
}

/**
 * Clients that reconnect over seconds may each make one warm read, and the
 * server does its own work once: neither may be the cold start over again.
 */
function checkReconnectCost(checks, evidence, profile, allowances) {
  const { solo, herd, pageHerd, coldHistory } = evidence.restart ?? {};
  const [soloAll, herdAll] = [restartWork(solo), restartWork(herd)];
  const sessions = evidence.arms?.large?.expectedSessions;
  checkStartCost(checks, "solo", soloAll, sessions, allowances.restart);
  checkStartCost(checks, "herd", herdAll, sessions, allowances.restart);
  checkHerdCost(checks, "restart.herd.cost", soloAll, herdAll, {
    metrics: ["providerSqliteJobs"],
    runs: HERD_RUNS,
  });
  const details = Object.values(coldHistory ?? {}).map(({ work }) => work);
  const warm = (metric) =>
    pageHerd?.soloWork && details.length
      ? workMetric(pageHerd.soloWork, metric) +
        Math.max(...details.map((work) => workMetric(work, metric)))
      : Number.NaN;
  // An append made while the server was down sweeps this store once.
  const { change = {} } = allowances.antigravity ?? {};
  const sweep = (metric) =>
    (sessions / LAYER2_PROVIDERS.length) * (change[metric] ?? 0);
  // How often the start walks the catalog or a store depends on when changes
  // are seen, so rows and files are bounded by the start cost above instead of
  // by what one client happened to meet.
  const metrics = ["sqlQueries", "sqlFullScans", "sqlWrites"];
  checkHerdCost(checks, "restart.herd.cost", soloAll, herdAll, {
    metrics,
    runs: RATIO,
    // A window of its own is also a write or two.
    extra: (metric) =>
      sweep(metric) +
      profile.clients * (metric === "sqlWrites" ? 2 : warm(metric)),
  });
  const background = (work) =>
    work && { lanes: { background: work.lanes.background ?? {} } };
  // Nothing the server does by itself may be done for each client.
  checkHerdCost(
    checks,
    "restart.herd.backgroundCost",
    background(soloAll),
    background(herdAll),
    { metrics, runs: RATIO, extra: sweep },
  );
}

/** One shared read, and only what each further client is known to add. */
export function checkPageHerd(checks, pageHerd, profile, allowance) {
  checks.equal("pageHerd.clients", pageHerd?.clients, profile.clients);
  checks.equal(
    "pageHerd.sameAnswer",
    pageHerd?.distinctAnswers?.every((count) => count === 1),
    true,
  );
  checkHerdCost(checks, "pageHerd.cost", pageHerd?.soloWork, pageHerd?.work, {
    metrics: WORK_METRICS,
    runs: 1,
    slack: HERD_SLACK,
    extra: (metric) => profile.clients * (allowance?.perClient[metric] ?? 0),
  });
}

function checkRestart(checks, evidence, profile, allowances) {
  const { solo, herd, pageHerd, follow } = evidence.restart ?? {};
  for (const [name, run] of Object.entries({ solo, herd })) {
    checks.none(`restart.${name}.updates`, run?.violations);
    for (const kind of ["sidebar", "inbox", "detail"])
      checks.atMost(
        `restart.${name}.${kind}UsableMs`,
        run?.usableMs?.[kind]?.last,
        profile.ceilings.startupMs,
      );
  }
  checks.equal("restart.herd.clients", herd?.clients, profile.clients);
  checks.equal("restart.herd.requests", herd?.requests, profile.clients * 3);
  checkReconnectCost(checks, evidence, profile, allowances);
  checkPageHerd(checks, pageHerd, profile, allowances.pageHerd);
  checks.none("restart.follow.updates", follow?.violations);
  checks.equal(
    "restart.follow.clientsUpdated",
    follow?.listedMs?.length,
    profile.clients,
  );
  checkHerdCost(
    checks,
    "restart.follow.catchUpCost",
    follow?.soloCatchUpWork,
    follow?.catchUpWork,
    { metrics: [...HERD_SOURCE_METRICS, ...HERD_SQL_METRICS], runs: 2 },
  );
}

function checkSlowStorage(checks, slow, profile) {
  checks.equal("slowStorage.jobHeld", slow?.heldOperations?.length > 0, true);
  checks.equal("slowStorage.barrierExpired", slow?.expired, false);
  checks.equal("slowStorage.heldUntilRelease", slow?.stillHeld, true);
  checks.equal("slowStorage.heldRequestAnswered", slow?.heldRequest?.ok, true);
  checks.none(
    "slowStorage.independentRequestsWaited",
    slow?.independent
      ?.filter(({ beforeRelease }) => !beforeRelease)
      .map(({ name }) => name),
  );
  checks.none(
    "slowStorage.independentRequestsMissing",
    INDEPENDENT_REQUESTS.filter(
      (required) => !slow?.independent?.some(({ name }) => name === required),
    ),
  );
  checks.equal(
    "slowStorage.heldRequestWaited",
    slow?.heldRequest?.beforeRelease,
    false,
  );
  checks.between(
    "slowStorage.heldRequestDrainMs",
    slow?.heldRequest?.drainMs,
    0,
    profile.ceilings.drainMs,
  );
  const { queuedUpdate } = slow ?? {};
  // The stopped job and the update's own read behind it.
  checks.atLeast(
    "slowStorage.queuedUpdate.pendingJobs",
    queuedUpdate?.pendingJobs,
    2,
  );
  checks.none(
    "slowStorage.queuedUpdate.readsWhileHeld",
    queuedUpdate?.readsWhileHeld,
  );
  checks.equal(
    "slowStorage.queuedUpdate.visibleBeforeRelease",
    queuedUpdate?.visibleBeforeRelease,
    false,
  );
  checks.between(
    "slowStorage.queuedUpdate.drainMs",
    queuedUpdate?.drainMs,
    0,
    profile.ceilings.drainMs,
  );
  checks.none("slowStorage.updates", slow?.violations);
  checks.equal("slowStorage.workersFailed", slow?.worker?.workersFailed, 0);
}

function checkRetention(checks, retention, profile) {
  const { budgets = {}, cycles = [], violations } = retention ?? {};
  checks.equal("retention.cycles", cycles.length, profile.retentionCycles);
  checks.none("retention.updates", violations);
  const [first, last] = [cycles[0], cycles.at(-1)];
  for (const [metric, budget] of Object.entries(budgets))
    checks.atMost(
      `retention.${metric}.budget`,
      Math.max(...cycles.map((cycle) => cycle[metric])),
      budget,
    );
  for (const metric of [
    "claudeTranscriptBytes",
    "codexEntryBytes",
    "markdownAugmentBytes",
    "catalogBytes",
  ])
    checks.atMost(
      `retention.${metric}.flat`,
      last?.[metric],
      (first?.[metric] ?? Number.NaN) * 1.1 + 64 * 1024,
    );
  checks.atMost(
    "retention.heapUsedBytes.flat",
    last?.heapUsedBytes,
    (first?.heapUsedBytes ?? Number.NaN) + HEAP_GROWTH_BYTES,
  );
  // What had been read longest ago is read from disk again, the rest is not.
  for (const provider of ["claude", "codex"])
    for (let index = 0; index < profile.retentionCycles; index += 1) {
      const seen = cycles[index]?.eviction?.[provider];
      const name = `retention.cycle${index}.${provider}`;
      const source = seen?.sourceBytes ?? Number.NaN;
      checks.atLeast(`${name}.oldestEvicted`, seen?.oldestBytes, source * 0.9);
      checks.atMost(`${name}.newestKept`, seen?.newestBytes, source * 0.1);
      checks.atMost(`${name}.rereadKept`, seen?.oldestAgainBytes, source * 0.1);
    }
}

export function evaluateHeadless(evidence, profile, allowances) {
  const checks = createChecks();
  const { small = {}, large = {} } = evidence.arms ?? {};
  const longMiB = profile.historyMiB[1];
  checks.equal(
    "fixture.sameOfferedWork",
    large.selectedDigest,
    small.selectedDigest ?? "missing",
  );
  checkPopulation(checks, { small, large }, allowances);
  checkHistory(checks, small.details, "warm", small, allowances, longMiB);
  checkHistory(
    checks,
    evidence.restart?.coldHistory,
    "coldProcess",
    large,
    allowances,
    longMiB,
  );
  checkRestart(checks, evidence, profile, allowances);
  checkSlowStorage(checks, evidence.slowStorage, profile);
  checkRetention(checks, evidence.retention, profile);
  return checks.hard;
}

const BROWSER_NODE_GROWTH = 1.1;

/** Mounted transcript rows; `RENDER_WINDOW_MAX_ROWS` in the client is 48. */
const MOUNTED_ROWS = 48;
/** Turns that must reach the page between the first typed key and the last. */
const UPDATES_WHILE_TYPING = 3;

/** An open transcript outgrew what a page mounts, then what it keeps. */
function checkTranscriptWindow(checks, name, window) {
  const { opened, windowed, trimmed, loadedTurns } = window ?? {};
  checks.equal(`${name}.openedTurns`, opened?.turns, KEPT_TURNS);
  checks.equal(`${name}.windowed`, windowed?.windowed, true);
  checks.between(`${name}.mountedEntries`, windowed?.entries, 1, MOUNTED_ROWS);
  checks.atMost(
    `${name}.mountedTurns`,
    windowed?.turns,
    (loadedTurns ?? Number.NaN) - 1,
  );
  // Few enough are left that all are mounted, so what is mounted is what is
  // kept: without the trim it would be all of them, behind a window.
  checks.equal(`${name}.unwindowedByTrim`, trimmed?.windowed, false);
  checks.equal(`${name}.keptTurns`, trimmed?.turns, KEPT_TURNS);
}

function checkBrowserCycles(checks, cycles, profile) {
  checks.equal("browser.cycles", cycles.length, profile.retentionCycles);
  for (const [cycle, { cache, windows }] of cycles.entries()) {
    for (const key of WINDOW_SESSIONS)
      checkTranscriptWindow(
        checks,
        `browser.cycle${cycle}.${key}`,
        windows?.[key],
      );
    checks.equal(`browser.cycle${cycle}.cache.newest`, cache?.newest, "cached");
    checks.equal(`browser.cycle${cycle}.cache.oldest`, cache?.oldest, "whole");
  }
  for (const [cycle, { opens }] of cycles.entries())
    for (const [key, open] of Object.entries(opens)) {
      checks.equal(`browser.cycle${cycle}.${key}.update`, open.markerRows, 1);
      checks.atMost(
        `browser.cycle${cycle}.${key}.mountedRows`,
        open.mountedRows,
        MOUNTED_ROWS * (1 + open.parkedLayers),
      );
    }
  // The first cycle fills caches; what it holds then is the plateau.
  const [first, last] = [cycles[0]?.retained, cycles.at(-1)?.retained];
  for (const metric of ["domNodes", "eventListeners"])
    checks.atMost(
      `browser.retention.${metric}.flat`,
      last?.[metric],
      (first?.[metric] ?? Number.NaN) * BROWSER_NODE_GROWTH + 500,
    );
  checks.atMost(
    "browser.retention.sessionLayers.flat",
    last?.sessionLayers,
    first?.sessionLayers ?? Number.NaN,
  );
  checks.atMost(
    "browser.retention.heapUsedMiB.flat",
    last?.heapUsedMiB,
    (first?.heapUsedMiB ?? Number.NaN) + 16,
  );
}

export function evaluateBrowser(evidence, profile) {
  const checks = createChecks();
  const { cycles = [], herd, sidebar, typing } = evidence;
  for (const load of ["first", "reload"])
    checks.atMost(
      `browser.sidebar.${load}.usableMs`,
      sidebar?.[load]?.usableMs,
      profile.ceilings.startupMs,
    );
  checks.equal(
    "browser.sidebar.sameAfterReload",
    sidebar?.reload?.rows,
    sidebar?.first?.rows ?? "missing",
  );
  checkBrowserCycles(checks, cycles, profile);
  checks.none("browser.typing.input", typing?.violations);
  checks.equal("browser.typing.finalValueKept", typing?.finalValueKept, true);
  checks.none("browser.typing.updates", typing?.missedOrRepeatedUpdates);
  checks.atLeast(
    "browser.typing.updatesRenderedWhileTyping",
    typing?.updatesRenderedWhileTyping,
    UPDATES_WHILE_TYPING,
  );
  // A recorder that misses a stall made on purpose has measured nothing.
  checks.atLeast(
    "browser.typing.controlledStallSeen",
    typing?.controlledStall?.keyMs,
    (typing?.controlledStall?.stallMs ?? Number.NaN) / 2,
  );
  checks.atMost(
    "browser.typing.slowestKeyMs",
    typing?.latency?.maxMs,
    profile.ceilings.drainMs,
  );
  checks.none("browser.pageErrors", evidence.pageErrors);
  checks.none("browser.herd.errors", herd?.errors);
  checks.equal("browser.herd.clients", herd?.clients, profile.clients - 1);
  checks.equal("browser.herd.ran", herd?.requests > profile.clients * 3, true);
  return checks.hard;
}

/**
 * The verdict of a nightly run. `hostEligibility` says how far to trust the
 * clock times; it cannot excuse a failed check, and cannot fail a sound run.
 */
export function nightlyVerdict({ checks, cleanup, error, hostEligibility }) {
  const failures = checks.filter(({ pass }) => !pass);
  const cleaned = cleanup.length > 0 && cleanup.every(({ pass }) => pass);
  return {
    pass: !error && checks.length > 0 && failures.length === 0 && cleaned,
    checks: checks.length,
    failures,
    error: error ? String(error.message ?? error).split("\n")[0] : null,
    cleanupPass: cleaned,
    timingGrade: hostEligibility.pass ? "comparable" : "diagnostic",
  };
}
