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

export function isDevReloadPreflightSkipped(root: string): boolean {
  return detector?.shouldSkipDevReloadPreflight(root) ?? false;
}

export async function isDevReloadPreflightSkippedAsync(
  root: string,
  signal?: AbortSignal,
): Promise<boolean> {
  return (
    (await detector?.shouldSkipDevReloadPreflightAsync(root, signal)) ?? false
  );
}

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
  if (
    preflightSkipped ??
    (await isDevReloadPreflightSkippedAsync(root, signal))
  )
    return;
  signal?.throwIfAborted();
  return detector.checkDevDependencyDriftAsync(root, signal);
}

export function getDevDependencyDrift(): DevDependencyDrift | undefined {
  const root = getDevReloadSourceRoot();
  if (!root) return;
  if (!detector) {
    void initializeDevDependencyDrift();
    return;
  }
  if (!isDevReloadPreflightSkipped(root)) {
    return detector.checkDevDependencyDrift(root);
  }
  return undefined;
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
