import type { DevManualRestartNotice } from "../packages/shared/dist/safe-restart.js";

export function readDevManualRestartStatus(
  root: string,
  env?: NodeJS.ProcessEnv,
): {
  files: string[];
  descriptorPath?: string;
  notice?: DevManualRestartNotice;
};
