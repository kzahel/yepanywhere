import { statSync } from "node:fs";
import { isAbsolute } from "node:path";

const TRACKED_RUN = /^ya-perf-suite-/;

/**
 * The worker that waits behind a file barrier before each provider SQLite
 * job, for a performance-suite run that proves slow provider storage holds up
 * nothing else. Undefined without `YA_PERF_PROVIDER_SQLITE_BARRIER`; a server
 * no suite run tracks refuses to start with it.
 *
 * The named directory carries the protocol: while it holds a file called
 * `hold`, the worker appends each waiting job's operation to `held` and blocks
 * (see `storage/provider-sqlite-barrier-worker.mjs`).
 */
export function readPerfProviderSqliteBarrierWorker(
  env: NodeJS.ProcessEnv = process.env,
): URL | undefined {
  const directory = env.YA_PERF_PROVIDER_SQLITE_BARRIER;
  if (directory === undefined) return undefined;
  if (!TRACKED_RUN.test(env.PERF_RUN_ID ?? "")) {
    throw new Error(
      "YA_PERF_PROVIDER_SQLITE_BARRIER requires a tracked performance-suite run",
    );
  }
  if (
    !isAbsolute(directory) ||
    !statSync(directory, { throwIfNoEntry: false })?.isDirectory()
  ) {
    throw new Error(
      "YA_PERF_PROVIDER_SQLITE_BARRIER must be an existing absolute directory",
    );
  }
  // The worker reads the directory from the environment it inherits.
  return new URL(
    "./storage/provider-sqlite-barrier-worker.mjs",
    import.meta.url,
  );
}
