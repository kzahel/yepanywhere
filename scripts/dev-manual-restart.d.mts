import type { DevManualRestartNotice } from "../packages/shared/dist/safe-restart.js";

export function readDevManualRestartStatus(
  root: string,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<{
  files: string[];
  verifyHost?: (signal: AbortSignal) => Promise<boolean>;
  notice?: DevManualRestartNotice;
}>;
