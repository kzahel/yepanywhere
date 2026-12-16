import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  DevDependencyDrift,
  DevReloadFailure,
} from "@yep-anywhere/shared/safe-restart";
import { checkDevDependencyDrift } from "../../../scripts/dev-reload-dependencies.mjs";

const sourceRoot = fileURLToPath(new URL("../../..", import.meta.url));

export function getDevReloadSourceRoot(): string | undefined {
  const wrapperRoot = process.env.YEP_DEV_SOURCE_ROOT;
  if (!wrapperRoot || resolve(wrapperRoot) !== resolve(sourceRoot)) return;
  return sourceRoot;
}

export function getDevDependencyDrift(): DevDependencyDrift | undefined {
  const root = getDevReloadSourceRoot();
  return root ? checkDevDependencyDrift(root) : undefined;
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
