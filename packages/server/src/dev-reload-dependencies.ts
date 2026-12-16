import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DevDependencyDrift,
  DevReloadFailure,
} from "@yep-anywhere/shared/safe-restart";

type Detector = typeof import("../../../scripts/dev-reload-dependencies.mjs");

const sourceRoot = fileURLToPath(new URL("../../..", import.meta.url));
const detectorUrl = new URL(
  "../../../scripts/dev-reload-dependencies.mjs",
  import.meta.url,
);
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
