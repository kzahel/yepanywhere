import type { SDKMessage } from "../sdk/types.js";

/** The part of a started queued compaction a provider message can advance. */
export interface QueuedCompactionProgress {
  boundary: boolean;
  ready: boolean;
  failed?: string;
  /** The failure is a lost dispatch reply rather than a provider refusal. */
  uncertain?: boolean;
}

/**
 * Apply one provider message to a started queued compaction.
 *
 * A boundary marked `compact_settled` comes from a provider whose compaction
 * is one atomic command that no turn result follows, so it is also terminal.
 * Evidence of success withdraws an uncertain failure: the provider compacted
 * after its reply was lost, and the operation completes normally.
 */
export function observeQueuedCompactionMessage(
  progress: QueuedCompactionProgress,
  message: SDKMessage,
): { failure?: string; withdrawn: boolean; settled: boolean } {
  let withdrawn = false;
  let settled = false;
  if (
    message.type === "system" &&
    (message.subtype === "compact_boundary" ||
      message.compact_result === "success")
  ) {
    progress.boundary = true;
    settled = message.compact_settled === true;
    if (settled) progress.ready = true;
    if (progress.uncertain && progress.failed !== undefined) {
      progress.failed = undefined;
      progress.uncertain = false;
      withdrawn = true;
    }
  }
  if (message.type === "result") progress.ready = true;
  if (
    (message.type === "error" && message.codexWillRetry !== true) ||
    message.is_error ||
    message.compact_result === "failed"
  ) {
    progress.uncertain = false;
    return {
      withdrawn,
      settled,
      failure:
        typeof message.compact_error === "string"
          ? message.compact_error
          : typeof message.error === "string"
            ? message.error
            : "Provider compaction failed",
    };
  }
  return { withdrawn, settled };
}
