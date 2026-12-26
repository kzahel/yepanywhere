/**
 * What one phase of the nightly profile cost the server, as counts that do not
 * depend on how fast or busy the runner is. Shared by the preloaded probe,
 * which takes the counts, and the driver, which compares them.
 */
import path from "node:path";

/** Which provider's store holds a file, or null for everything else. */
export function nativeRootMatcher(roots) {
  const entries = Object.entries(roots).map(([provider, root]) => [
    provider,
    path.resolve(root),
  ]);
  return (file) => {
    if (typeof file !== "string") return null;
    const match = entries.find(
      ([, root]) => file === root || file.startsWith(root + path.sep),
    );
    return match ? match[0] : null;
  };
}

const WRITES = /^(INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER)\b/i;
const WRITING_CTE = /^WITH\b[\s\S]*\b(INSERT INTO|UPDATE|DELETE FROM)\b/i;

/** "write" for a statement that changes a database, "read" for the rest. */
export function sqlKind(sql) {
  const statement = sql.replace(/^(\s|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "");
  return WRITES.test(statement) || WRITING_CTE.test(statement)
    ? "write"
    : "read";
}

export function createWorkSample() {
  const lanes = {};
  const requests = {};
  return {
    count(lane, metric, amount = 1) {
      lanes[lane] ??= {};
      lanes[lane][metric] = (lanes[lane][metric] ?? 0) + amount;
    },
    request(route) {
      requests[route] = (requests[route] ?? 0) + 1;
    },
    snapshot: () => ({ lanes, requests }),
  };
}

/** Adds samples together, lane by lane. */
export function mergeWork(samples) {
  const merged = createWorkSample();
  const requests = {};
  let elapsedMs = 0;
  let cpuMs = 0;
  let eventLoopDelayMaxMs = 0;
  for (const { lanes, requests: routes, diagnostic } of samples) {
    for (const [lane, metrics] of Object.entries(lanes))
      for (const [metric, amount] of Object.entries(metrics))
        merged.count(lane, metric, amount);
    for (const [route, count] of Object.entries(routes))
      requests[route] = (requests[route] ?? 0) + count;
    elapsedMs += diagnostic?.elapsedMs ?? 0;
    cpuMs += diagnostic?.cpuMs ?? 0;
    eventLoopDelayMaxMs = Math.max(
      eventLoopDelayMaxMs,
      diagnostic?.eventLoopDelayMaxMs ?? 0,
    );
  }
  return {
    ...merged.snapshot(),
    requests,
    diagnostic: { elapsedMs, cpuMs, eventLoopDelayMaxMs },
  };
}

/** One metric's total over the named lanes, or over all of them. */
export function workTotal(work, metric, lanes = Object.keys(work.lanes)) {
  return lanes.reduce(
    (total, lane) => total + (work.lanes[lane]?.[metric] ?? 0),
    0,
  );
}

const NATIVE_METRICS = [
  "nativeStats",
  "nativeDirectoryReads",
  "nativeOpens",
  "nativeBytes",
];

/** Any of these means the server is still at work, whichever lane it is in. */
const ACTIVITY_METRICS = [...NATIVE_METRICS, "jobs", "sqlQueries", "sqlWrites"];

/** Long enough to see that work an earlier phase waited out has ended. */
const SETTLED_MS = 200;

/** Every sample from now until the server has read no file and run no SQL for `quietMs`. */
async function samplesUntilQuiet(server, wait, quietMs, limitMs) {
  const samples = [];
  let quiet = 0;
  const deadline = performance.now() + limitMs;
  while (quiet < quietMs) {
    const pause = Math.min(100, quietMs);
    await wait(pause);
    const sample = await server.takeWork();
    samples.push(sample);
    const busy =
      sample.inFlight > 0 ||
      ACTIVITY_METRICS.some((metric) => workTotal(sample, metric) > 0);
    quiet = busy ? 0 : quiet + pause;
    if (performance.now() > deadline)
      throw new Error(`The server was still working after ${limitMs} ms`);
  }
  return samples;
}

/**
 * All the server does from the last sample until it is quiet, for work that
 * goes on after the requests that began it: nothing is let finish uncounted.
 */
export async function settleWork(server, wait, quietMs, limitMs) {
  return mergeWork(await samplesUntilQuiet(server, wait, quietMs, limitMs));
}

/**
 * Run `operation` and return everything the server did for it. Work left over
 * from earlier is let finish first; work the operation leaves behind is
 * counted until the server has read no file and run no SQL for `quietMs`.
 */
export async function measureWork(server, wait, operation, quietMs, limitMs) {
  await samplesUntilQuiet(server, wait, SETTLED_MS, limitMs);
  const result = await operation();
  const immediate = await server.takeWork();
  return {
    result,
    work: mergeWork([
      immediate,
      await settleWork(server, wait, quietMs, limitMs),
    ]),
  };
}
