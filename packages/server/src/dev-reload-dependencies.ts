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
let manualRestartDetector:
  | typeof import("../../../scripts/dev-manual-restart.mjs")
  | undefined;
let detector: Detector | undefined;
let loading: Promise<void> | undefined;

export function getDevReloadSourceRoot(): string | undefined {
  const wrapperRoot = process.env.YEP_DEV_SOURCE_ROOT;
  if (
    wrapperRoot &&
    resolve(wrapperRoot) === resolve(sourceRoot) &&
    existsSync(detectorUrl)
  ) {
    return sourceRoot;
  }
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

export async function initializeDevManualRestart(): Promise<void> {
  if (!getDevReloadSourceRoot() || !existsSync(manualRestartUrl)) return;
  try {
    manualRestartDetector ??= await import(manualRestartUrl.href);
  } catch (error) {
    console.warn("[Dev] Could not load manual restart detector:", error);
  }
}

export function getDevManualRestartStatus() {
  const root = getDevReloadSourceRoot();
  if (!root || !manualRestartDetector) return;
  const wrapper = getModuleEnv("dev-wrapper");
  const host = getModuleEnv("provider-runtime");
  try {
    return manualRestartDetector.readDevManualRestartStatus(root, {
      YEP_DEV_WRAPPER_IDENTITY: wrapper.IDENTITY,
      YEP_DEV_WRAPPER_PID: wrapper.PID,
      YEP_DEV_PROVIDER_HOST_OWNERSHIP:
        process.env.YEP_DEV_PROVIDER_HOST_OWNERSHIP,
      YEP_PROVIDER_RUNTIME_DIR: host.DIR,
      YEP_PROVIDER_RUNTIME_DESCRIPTOR: host.DESCRIPTOR,
      YEP_PROVIDER_RUNTIME_SOCKET: host.SOCKET,
      YEP_PROVIDER_RUNTIME_TOKEN_FILE: host.TOKEN_FILE,
    });
  } catch {
    // Source paths may be temporarily unreadable during a checkout update.
  }
}

export function isDevReloadPreflightSkipped(root: string): boolean {
  return detector?.shouldSkipDevReloadPreflight(root) ?? false;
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
