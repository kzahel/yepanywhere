import type { SDKMessage } from "../sdk/types.js";
import type { LocalNotice } from "./local-notice.js";
import { extractMessageText } from "./provider-runtime-status.js";
import { isResumeDropsTurnRefusalText } from "./resume-truncation.js";

export function describeClaudeSdkApiError(message: SDKMessage): string {
  const status = message.apiErrorStatus;
  const statusText =
    typeof status === "number" || typeof status === "string"
      ? `status ${status}`
      : "unknown status";
  const detail = extractMessageText(message);
  return detail
    ? `Claude SDK API error (${statusText}): ${detail}`
    : `Claude SDK API error (${statusText})`;
}

/**
 * Check if an error indicates the underlying Claude process was terminated.
 */
export function isProcessTerminationError(error: Error): boolean {
  // SDK initialization may wrap a missing executable without preserving
  // ENOENT in its outer message. Bound cause traversal also handles cycles.
  let cause: unknown = error;
  for (let depth = 0; depth < 4 && cause instanceof Error; depth++) {
    const message = cause.message || "";
    if (
      message.includes("ProcessTransport is not ready") ||
      message.includes("not ready for writing") ||
      message.includes("process exited") ||
      message.includes("SIGTERM") ||
      message.includes("SIGKILL") ||
      message.includes("Claude Code native binary not found") ||
      message.includes("Claude Code executable not found") ||
      // SDK wraps spawn errors; the executable spelling varies.
      message.includes("ENOENT")
    )
      return true;
    cause = cause.cause;
  }
  return false;
}

/** The transcript notice for an unrequested provider death during a turn. */
export function providerFailureNotice(error: Error): LocalNotice {
  // A refused rewind also ends the process, but deliberately: the dropped
  // range held content outside the declared turn, so the turns were kept.
  const content = isResumeDropsTurnRefusalText(error.message)
    ? "Claude refused the rewind and exited; the dropped turns were kept"
    : "Provider process ended unexpectedly; this turn was not interrupted by you";
  return {
    content,
    details: [error.message],
    detailsOpen: true,
  };
}
