import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DevDependencyDrift,
  DevReloadFailure,
} from "@yep-anywhere/shared/safe-restart";

import { getModuleEnv } from "./yaModuleEnv.js";

type Detector = typeof import("../../../scripts/dev-reload-dependencies.mjs");

const sourceRoot = fileURLToPath(new URL("../../..", import.meta.url));
const detectorUrl = new URL(
  "../../../scripts/dev-reload-dependencies.mjs",
  import.meta.url,
);
const manualRestartUrl = new URL(
  "../../../scripts/dev-manual-restart.mjs",
  import.meta.url,
);
let detector: Detector | undefined;
let loading: Promise<void> | undefined;

/** The newest finished drift check, whoever asked for it. */
let latestDrift: DevDependencyDrift | undefined;
let latestCheck = 0;
let startedChecks = 0;
let statusCheck: Promise<DevDependencyDrift | undefined> | undefined;
const driftWatches = new Set<symbol>();

function configuredSourceRoot(): string | undefined {
  const wrapperRoot = process.env.YEP_DEV_SOURCE_ROOT;
  if (wrapperRoot && resolve(wrapperRoot) === resolve(sourceRoot)) {
    return sourceRoot;
  }
  return undefined;
}

export function getDevReloadSourceRoot(): string | undefined {
  const root = configuredSourceRoot();
  return root && existsSync(detectorUrl) ? root : undefined;
}

export async function initializeDevDependencyDrift(): Promise<void> {
  if (!getDevReloadSourceRoot()) return;
  loading ??= (async () => {
    try {
      detector = await import(detectorUrl.href);
    } catch (error) {
      console.warn("[Dev] Could not load dependency drift detector:", error);
    }
  })();
  await loading;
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
  const root = getDevReloadSourceRoot();
  if (!root || !existsSync(manualRestartUrl)) return;
  const manualRestartDetector = (await import(
    manualRestartUrl.href
  )) as typeof import("../../../scripts/dev-manual-restart.mjs");
  signal?.throwIfAborted();
  const wrapper = getModuleEnv("dev-wrapper");
  const host = getModuleEnv("provider-runtime");
  return manualRestartDetector.readDevManualRestartStatus(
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

export async function isDevReloadPreflightSkippedAsync(
  root: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    (await detector?.shouldSkipDevReloadPreflightAsync(root, signal)) ?? false
  );
}

/** Reads the current files. A restart decision must not trust an older check. */
export async function getDevDependencyDriftAsync(
  signal?: AbortSignal,
  preflightSkipped?: boolean,
): Promise<DevDependencyDrift | undefined> {
  signal?.throwIfAborted();
  const root = configuredSourceRoot();
  if (!root) return;
  if (!detector) {
    await initializeDevDependencyDrift();
    signal?.throwIfAborted();
    if (!detector) return;
  }
  const check = ++startedChecks;
  const skipped =
    preflightSkipped ?? (await isDevReloadPreflightSkippedAsync(root, signal));
  signal?.throwIfAborted();
  const drift = skipped
    ? undefined
    : await detector.checkDevDependencyDriftAsync(root, signal);
  // A slow check must not replace the result of one that started after it.
  if (check > latestCheck) {
    latestCheck = check;
    latestDrift = drift;
  }
  return drift;
}

/** The newest finished check, for callers that cannot wait for another. */
export function getLatestDevDependencyDrift(): DevDependencyDrift | undefined {
  return latestDrift;
}

/**
 * Drift for status reads. While a watcher rechecks every change this is its
 * last result, so a stalled disk cannot delay a poll. Otherwise concurrent
 * callers share one check of the current files.
 */
export function readDevDependencyDrift(): Promise<
  DevDependencyDrift | undefined
> {
  if (driftWatches.size > 0 && latestCheck > 0)
    return Promise.resolve(latestDrift);
  statusCheck ??= getDevDependencyDriftAsync().finally(() => {
    statusCheck = undefined;
  });
  return statusCheck;
}

/** Declares that the caller rechecks drift on every change until released. */
export function holdDevDependencyDriftWatch(): () => void {
  const watch = Symbol("dev-dependency-drift");
  driftWatches.add(watch);
  return () => {
    driftWatches.delete(watch);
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
