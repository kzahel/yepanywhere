/**
 * The lifecycle of a nightly run: admit the host, build, measure, judge, sweep
 * and write the result, whether or not the run got to the end.
 */
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import process from "node:process";
import {
  PERF_RUN_MARKER_PREFIX,
  SUITE_VERSION,
  readJson,
  requirePositiveInteger,
  round,
} from "./core.mjs";
import {
  assessHostEligibility,
  readHostCapacity,
  readHostSample,
  summarizeHostWindow,
} from "./host-profile.mjs";
import { runBrowser } from "./layer2-browser-driver.mjs";
import {
  evaluateBrowser,
  evaluateHeadless,
  nightlyVerdict,
} from "./layer2-evaluation.mjs";
import { LAYER2_FIXTURE_VERSION } from "./layer2-fixture.mjs";
import { runHeadless } from "./layer2-headless-driver.mjs";
import {
  gitRevision,
  harnessIdentity,
  installSignalSweep,
  prepareBuiltClientCheckout,
  reapPerfRun,
  requireCleanPerfHost,
  setActivePerfRunMarker,
  wait,
} from "./process-fixture.mjs";
import { resolveHostEligibilityPolicy } from "./ratchet-evaluation.mjs";

const DRIVERS = {
  // How many populations each compares, and the sizes only it needs.
  "nightly-headless": {
    run: runHeadless,
    evaluate: evaluateHeadless,
    populations: 2,
    fields: [],
  },
  "nightly-browser": {
    run: runBrowser,
    evaluate: evaluateBrowser,
    populations: 1,
    fields: ["windowReplies", "transcriptCacheMiB"],
  },
};

export const isNightlyDriver = (driver) => Object.hasOwn(DRIVERS, driver);

export function resolveNightlyProfile(config, driver, name) {
  const { fields, populations } = DRIVERS[driver];
  const profile = config.layer2?.scenarios?.[name];
  if (!profile) throw new Error(`Unknown nightly scenario: ${name}`);
  const label = `layer2.scenarios.${name}`;
  for (const field of [
    "projects",
    "fillerBytes",
    "clients",
    "pageLimit",
    "retentionCycles",
    "cacheBudgetMiB",
    ...fields,
  ])
    requirePositiveInteger(profile[field], `${label}.${field}`);
  for (const [field, value] of Object.entries(profile.ceilings ?? {}))
    requirePositiveInteger(value, `${label}.ceilings.${field}`);
  for (const [field, count] of [
    ["populations", populations],
    ["historyMiB", 2],
  ]) {
    const sizes = profile[field];
    if (!Array.isArray(sizes) || sizes.length !== count)
      throw new Error(`${label}.${field} must name ${count} size(s)`);
    for (const [index, size] of sizes.entries()) {
      requirePositiveInteger(size, `${label}.${field}[${index}]`);
      if (index > 0 && size <= sizes[index - 1])
        throw new Error(`${label}.${field} must grow`);
    }
  }
  if (typeof profile.seed !== "string" || !profile.seed)
    throw new Error(`${label}.seed must be a nonempty string`);
  if (profile.retentionCycles < 3)
    throw new Error(`${label}.retentionCycles must be at least 3`);
  // A page must hold every session the clients follow in both populations.
  if (profile.pageLimit > profile.populations[0] || profile.pageLimit < 40)
    throw new Error(`${label}.pageLimit must be 40 to the small population`);
  return { name, ...profile };
}

function createSteps() {
  const steps = [];
  const step = async (name, operation) => {
    const started = performance.now();
    const entry = { name, ms: null, ok: false };
    steps.push(entry);
    try {
      const result = await operation();
      entry.ok = true;
      return result;
    } finally {
      entry.ms = round(performance.now() - started, 0);
      console.log(`  ${entry.ok ? "ok  " : "FAIL"} ${name} (${entry.ms} ms)`);
    }
  };
  return { step, steps };
}

async function measureHostBaseline(policy) {
  const capacity = await readHostCapacity();
  const start = await readHostSample(capacity);
  await wait(policy.baselineSampleMs);
  const end = await readHostSample(capacity);
  const window = summarizeHostWindow(capacity, start, end);
  const eligibility = assessHostEligibility(capacity, window, policy);
  console.log(
    `YA_PERF_HOST_JSON ${JSON.stringify({ capacity, baseline: { start, end, window }, eligibility })}`,
  );
  return { capacity, eligibility, start: end };
}

function printVerdict(verdict) {
  for (const { name, actual, min, max, expected } of verdict.failures) {
    const allowed = [
      min === undefined ? null : `at least ${min}`,
      max === undefined ? null : `at most ${max}`,
    ].filter(Boolean);
    console.log(
      `FAIL ${name}: ${JSON.stringify(actual)}, ` +
        (allowed.join(" and ") || `expected ${JSON.stringify(expected)}`),
    );
  }
  if (verdict.error) console.log(`FAIL run: ${verdict.error}`);
  console.log(
    `${verdict.pass ? "PASS" : "FAIL"} ${verdict.checks - verdict.failures.length}` +
      `/${verdict.checks} checks; clock times are ${verdict.timingGrade}`,
  );
}

export async function runNightly(options, { checkout, harnessRepository }) {
  const config = await readJson(options.config);
  const profile = resolveNightlyProfile(
    config,
    options.driver,
    options.scenario,
  );
  const driver = DRIVERS[options.driver];
  const policy = resolveHostEligibilityPolicy(config, options.driver);
  await requireCleanPerfHost();
  const revision = await gitRevision(checkout);
  const harness = await harnessIdentity(harnessRepository, options, config, {});
  const output = path.resolve(
    options.output ??
      path.join(
        import.meta.dirname,
        "results",
        `${options.label}-${options.driver}-${options.scenario}-${revision.slice(0, 8)}.json`,
      ),
  );
  const history = path.resolve(
    options.history ?? path.join(path.dirname(output), "history.jsonl"),
  );
  await mkdir(path.dirname(output), { recursive: true });
  const preparation =
    options.build === "reuse"
      ? { reused: true, excludedFromMeasurement: true }
      : await prepareBuiltClientCheckout(checkout, revision);

  const runMarker =
    `${PERF_RUN_MARKER_PREFIX}${process.pid}-${Date.now()}-` +
    createHash("sha256")
      .update(`${options.driver}:${options.scenario}:${revision}`)
      .digest("hex")
      .slice(0, 8);
  setActivePerfRunMarker(runMarker);
  const removeSignalSweep = installSignalSweep(runMarker);
  const host = await measureHostBaseline(policy);
  const workRoot = await mkdtemp(path.join(tmpdir(), "ya-nightly-"));
  const { step, steps } = createSteps();
  const evidence = {};
  const cleanup = [];
  let error = null;
  console.log(`${options.driver}/${options.scenario} at ${revision}`);
  try {
    await driver.run(
      {
        checkout,
        logRoot: path.join(path.dirname(output), "logs"),
        portBase: config.server.portBase,
        profile,
        runMarker,
        step,
        workRoot,
      },
      evidence,
    );
  } catch (caught) {
    error = caught;
    console.error(caught.stack);
  }
  try {
    cleanup.push(await reapPerfRun(runMarker, "SWEEP-FINAL"));
  } catch (caught) {
    error ??= caught;
  } finally {
    removeSignalSweep();
    setActivePerfRunMarker(null);
    await rm(workRoot, { recursive: true, force: true });
  }

  const hostEnd = await readHostSample(host.capacity);
  const checks = driver.evaluate(evidence, profile, config.layer2.allowances);
  const verdict = nightlyVerdict({
    checks,
    cleanup,
    error,
    hostEligibility: host.eligibility,
  });
  const result = {
    schemaVersion: 1,
    suiteVersion: SUITE_VERSION,
    fixtureVersion: LAYER2_FIXTURE_VERSION,
    recordedAt: new Date().toISOString(),
    driver: options.driver,
    scenario: options.scenario,
    label: options.label,
    revision,
    harness,
    preparation,
    parameters: profile,
    host: {
      capacity: host.capacity,
      eligibility: host.eligibility,
      start: host.start,
      end: hostEnd,
      window: summarizeHostWindow(host.capacity, host.start, hostEnd),
    },
    verdict,
    steps,
    cleanup,
    checks,
    evidence,
  };
  await writeFile(output, `${JSON.stringify(result, null, 1)}\n`);
  const { evidence: _, checks: __, ...compact } = result;
  await appendFile(history, `${JSON.stringify(compact)}\n`);
  printVerdict(verdict);
  console.log(`wrote ${output}`);
  console.log(
    `YA_PERF_RESULT_JSON ${JSON.stringify({
      schemaVersion: 1,
      output,
      revision,
      driver: options.driver,
      scenario: options.scenario,
      hostEligible: host.eligibility.pass,
      pass: verdict.pass,
      failures: verdict.failures.map(({ name }) => name),
      steps,
    })}`,
  );
  if (!verdict.pass) process.exitCode = 1;
}
