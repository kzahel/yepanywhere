import type { DevManualRestartNotice } from "../packages/shared/dist/safe-restart.js";

export function readDevManualRestartStatus(
  root: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
  activeHost?: { hostSha256?: string; hostDependencySha256?: string },
): Promise<{
  files: string[];
  verifyHost?: (signal: AbortSignal) => Promise<boolean>;
  notice?: DevManualRestartNotice;
}>;
