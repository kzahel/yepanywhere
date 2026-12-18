import type {
  NativeSessionRef,
  ProviderRuntimeStatus,
} from "@yep-anywhere/shared";
import { buildAntigravityTerminalStatusFromFields } from "../supervisor/provider-runtime-status.js";
import { readAntigravityLatestStepError } from "./antigravity-db-errors.js";

/**
 * Recover a terminal Antigravity turn error (`step_type = 17`, e.g. HTTP 429
 * `QUOTA_EXHAUSTED`) when it is the latest step in `conversations/<id>.db`.
 * Uses an O(1) read-only tail check without creating `-wal`/`-shm` sidecars;
 * returns `null` as soon as a subsequent turn appends another step.
 */
export async function readAntigravityLatestTerminalStatus(
  native: NativeSessionRef,
): Promise<ProviderRuntimeStatus> {
  if (native.family !== "antigravity") return null;
  const step = await readAntigravityLatestStepError(
    native.storageScope,
    native.id,
  );
  if (!step?.timestamp) return null;
  return buildAntigravityTerminalStatusFromFields(
    step,
    "antigravity.db.error_step",
    step.timestamp,
  );
}
