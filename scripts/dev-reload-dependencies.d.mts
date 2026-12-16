import type { DevDependencyDrift } from "../packages/shared/dist/safe-restart.js";

export const dependencyManifestPaths: readonly string[];
export const rootLock: string;
export const installedLock: string;
export function checkDevDependencyDrift(
  root: string,
): DevDependencyDrift | undefined;
