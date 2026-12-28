import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DevDependencyDrift,
  DevReloadFailure,
} from "@yep-anywhere/shared/safe-restart";

import { getModuleEnv } from "./yaModuleEnv.js";

type Detector = typeof import("../../../scripts/dev-reload-dependencies.mjs");
type ManualRestart = typeof import("../../../scripts/dev-manual-restart.mjs");

const sourceRoot = fileURLToPath(new URL("../../..", import.meta.url));
const detectorUrl = new URL(
  "../../../scripts/dev-reload-dependencies.mjs",
  import.meta.url,
);
const manualRestartUrl = new URL(
  "../../../scripts/dev-manual-restart.mjs",
  import.meta.url,
);
let hasCheckoutScripts = false;
let detector: Detector | undefined;
let manualRestart: ManualRestart | undefined;
let loading: Promise<void> | undefined;

/** The newest finished drift check, whoever asked for it. */
let latestDrift: DevDependencyDrift | undefined;
let latestSkipped = false;
let latestCheck = 0;
let startedChecks = 0;
let statusCheck: Promise<DevDependencyDrift | undefined> | undefined;
/** Set while a watch vouches for checks that started after `since`. */
let coverage: { since: number; recheck?: () => void } | undefined;

function configuredSourceRoot(): string | undefined {
  const wrapperRoot = process.env.YEP_DEV_SOURCE_ROOT;
  if (wrapperRoot && resolve(wrapperRoot) === resolve(sourceRoot)) {
    return sourceRoot;
  }
  return undefined;
}

/** The wrapper's checkout, known once `initializeDevDependencyDrift` settles. */
export function getDevReloadSourceRoot(): string | undefined {
  return hasCheckoutScripts ? configuredSourceRoot() : undefined;
}

/** A packaged server has no checkout scripts. */
async function findDevReloadSourceRoot(): Promise<string | undefined> {
  if (!hasCheckoutScripts && configuredSourceRoot()) {
    hasCheckoutScripts = await access(detectorUrl).then(
      () => true,
      () => false,
    );
  }
  return getDevReloadSourceRoot();
}

export async function initializeDevDependencyDrift(): Promise<void> {
  if (!(await findDevReloadSourceRoot())) return;
  loading ??= (async () => {
    try {
      const loaded: Detector = await import(detectorUrl.href);
      // Node loads these packages' own modules synchronously, so do it at
      // startup instead of in the first request.
      await loaded.loadDevDependencyParsers();
      detector = loaded;
    } catch (error) {
      console.warn("[Dev] Could not load dependency drift detector:", error);
    }
  })();
  await loading;
}

/** Loads the manual restart reader, and with it the TypeScript parser. */
export async function initializeDevManualRestart(): Promise<void> {
  if (!(await findDevReloadSourceRoot())) return;
  try {
    manualRestart ??= (await import(manualRestartUrl.href)) as ManualRestart;
  } catch (error) {
    console.warn("[Dev] Could not load manual restart detector:", error);
  }
}

export function getDevManualRestartDescriptorPath() {
  return getModuleEnv("dev-wrapper").PROVIDER_HOST_OWNERSHIP === "none"
    ? undefined
    : getModuleEnv("provider-runtime").DESCRIPTOR;
}

export async function readDevManualRestartStatus(
  signal?: AbortSignal,
  activeHost?: { hostSha256?: string; hostDependencySha256?: string },
) {
  const root = await findDevReloadSourceRoot();
  if (!root) return;
  manualRestart ??= (await import(manualRestartUrl.href)) as ManualRestart;
  signal?.throwIfAborted();
  const wrapper = getModuleEnv("dev-wrapper");
  const host = getModuleEnv("provider-runtime");
  return manualRestart.readDevManualRestartStatus(
    root,
    {
      YEP_DEV_WRAPPER_IDENTITY: wrapper.IDENTITY,
      YEP_DEV_WRAPPER_PID: wrapper.PID,
      YEP_DEV_WRAPPER_PROVIDER_HOST_OWNERSHIP: wrapper.PROVIDER_HOST_OWNERSHIP,
      YEP_PROVIDER_RUNTIME_DIR: host.DIR,
      YEP_PROVIDER_RUNTIME_DESCRIPTOR: host.DESCRIPTOR,
      YEP_PROVIDER_RUNTIME_SOCKET: host.SOCKET,
      YEP_PROVIDER_RUNTIME_TOKEN_FILE: host.TOKEN_FILE,
    },
    signal,
    activeHost,
  );
}

interface DevDependencyCheck {
  /** Whether the operator turned the check off, which reports no drift. */
  skipped: boolean;
  drift: DevDependencyDrift | undefined;
}

/** Reads the current files, `.env` included, as one numbered check. */
async function readDevDependencyCheck(signal?: AbortSignal): Promise<
  DevDependencyCheck & {
    latestSkipped: boolean;
    latestDrift: DevDependencyDrift | undefined;
  }
> {
  signal?.throwIfAborted();
  const root = configuredSourceRoot();
  if (root && !detector) {
    await initializeDevDependencyDrift();
    signal?.throwIfAborted();
  }
  if (!root || !detector) {
    return {
      skipped: false,
      drift: undefined,
      latestSkipped: false,
      latestDrift: undefined,
    };
  }
  // Numbered before its first read: anything read earlier would be older than
  // the number claims.
  const check = ++startedChecks;
  const skipped = await detector.shouldSkipDevReloadPreflightAsync(
    root,
    signal,
  );
  signal?.throwIfAborted();
  const drift = skipped
    ? undefined
    : await detector.checkDevDependencyDriftAsync(root, signal);
  signal?.throwIfAborted();
  // A slow check must not replace the result of one that started after it.
  if (check > latestCheck) {
    latestCheck = check;
    latestDrift = drift;
    latestSkipped = skipped;
  }
  return { skipped, drift, latestSkipped, latestDrift };
}

/**
 * Reads the current files and returns the latest accepted snapshot so a slow
 * watcher check cannot regress baseline or broadcast state.
 */
export async function checkDevDependencies(
  signal?: AbortSignal,
): Promise<DevDependencyCheck> {
  const { latestSkipped, latestDrift } = await readDevDependencyCheck(signal);
  return { skipped: latestSkipped, drift: latestDrift };
}

/** Reads the current files. A restart decision must not trust an older check. */
export async function getDevDependencyDriftAsync(
  signal?: AbortSignal,
): Promise<DevDependencyDrift | undefined> {
  return (await readDevDependencyCheck(signal)).drift;
}

/** The newest finished check, for callers that cannot wait for another. */
export function getLatestDevDependencyDrift(): DevDependencyDrift | undefined {
  return latestDrift;
}

/**
 * Drift for status reads. While a watch covers the inputs this is the last
 * result, so a stalled disk cannot delay a poll. Otherwise concurrent callers
 * share one check of the current files.
 */
export function readDevDependencyDrift(): Promise<
  DevDependencyDrift | undefined
> {
  if (coverage && latestCheck > coverage.since) {
    coverage.recheck?.();
    return Promise.resolve(latestDrift);
  }
  statusCheck ??= getDevDependencyDriftAsync().finally(() => {
    statusCheck = undefined;
  });
  return statusCheck;
}

/**
 * Declares that the caller now watches every input and checks drift on each
 * change. Status reads trust only checks that start after this. `recheck` runs
 * on each of those reads, for inputs whose changes the watch can miss.
 */
export function coverDevDependencyDrift(recheck?: () => void): () => void {
  const covering = { since: startedChecks, recheck };
  coverage = covering;
  return () => {
    if (coverage === covering) coverage = undefined;
  };
}

export function staleDependenciesFailure(
  drift: DevDependencyDrift,
): DevReloadFailure {
  return {
    ok: false,
    code: "stale-dependencies",
    error: drift.error,
    hint: drift.hint,
  };
}
