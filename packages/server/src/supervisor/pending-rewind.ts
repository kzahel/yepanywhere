import { getLogger } from "../logging/logger.js";
import type { Process } from "./Process.js";
import type { ModelSettings } from "./model-settings.js";
import {
  resolveResumeTruncation,
  type ResumeTruncation,
} from "./resume-truncation.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import type { ProviderName } from "@yep-anywhere/shared";

type PendingRewindHost = Pick<SupervisorOptions, "sessionMetadataService">;

/**
 * The resume truncation every launcher passes to its provider: the
 * session's pending rewind, else the caller's own cut. Paired with
 * `consumePendingRewind` once the process exists.
 */
export function resolveLaunchTruncation(
  host: PendingRewindHost,

  resumeSessionId: string | undefined,
  providerName: ProviderName,
  modelSettings: ModelSettings | undefined,
): ResumeTruncation {
  return resolveResumeTruncation({
    resumeSessionId,
    providerName,
    pendingRewind: resumeSessionId
      ? host.sessionMetadataService?.getPendingRewind?.(resumeSessionId)
      : undefined,
    requested: modelSettings,
  });
}

/**
 * A launch that passed a pending rewind's truncation has applied it: the
 * record stops being pending and the process remembers which record, so a
 * later drop-guard refusal from the provider can delete exactly that one.
 */
export async function consumePendingRewind(
  host: PendingRewindHost,

  process: Process,
  resumeSessionId: string | undefined,
  truncation: { rewindRecordId?: string },
): Promise<void> {
  if (!resumeSessionId || !truncation.rewindRecordId) return;
  process.appliedRewindRecordId = truncation.rewindRecordId;
  await host.sessionMetadataService?.clearPendingRewind?.(resumeSessionId);
}

/**
 * The provider refused the guarded truncation. The refusal is deterministic
 * (topics/session-rewind.md), so the record is deleted rather than retried:
 * the rows it grouped are live again, every viewer reloads, and the next
 * send resumes the full chain.
 */
export async function discardRefusedRewind(
  host: Pick<SupervisorOptions, "eventBus" | "sessionMetadataService">,
  process: Process,
): Promise<void> {
  const recordId = process.appliedRewindRecordId;
  if (!recordId) return;
  process.appliedRewindRecordId = undefined;
  getLogger().warn(
    {
      event: "session_rewind_refused",
      sessionId: process.sessionId,
      processId: process.id,
      projectId: process.projectId,
      rewindRecordId: recordId,
    },
    "Provider refused the same-session rewind; record deleted",
  );
  await host.sessionMetadataService?.removeRewindRecord?.(
    process.sessionId,
    recordId,
  );
  host.eventBus?.emit({
    type: "session-metadata-changed",
    sessionId: process.sessionId,
    projectId: process.projectId,
    rewindRecordRemoved: recordId,
    timestamp: new Date().toISOString(),
  });
}
