import type { DevDependencyDrift } from "../packages/shared/dist/safe-restart.js";

export const dependencyManifestPaths: readonly string[];
export const rootLock: string;
export const installedLock: string;
export const skipDevReloadPreflightEnv: string;
export function shouldSkipDevReloadPreflight(root: string): boolean;
export function shouldSkipDevReloadPreflightAsync(
  root: string,
  signal?: AbortSignal,
): Promise<boolean>;
export function loadDevDependencyParsers(): Promise<unknown>;
export function checkDevDependencyDrift(
  root: string,
): DevDependencyDrift | undefined;
export function checkDevDependencyDriftAsync(
  root: string,
  signal?: AbortSignal,
): Promise<DevDependencyDrift | undefined>;
