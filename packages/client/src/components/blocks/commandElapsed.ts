import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
import {
  formatCommandDuration,
  getCommandResultMeta,
} from "@yep-anywhere/shared/transcript/shellToolOutput";

interface CommandElapsed {
  seconds: number;
  kind: "running" | "reported" | "approximate";
}

export interface CommandElapsedParams {
  toolInput: unknown;
  structuredResult: unknown;
  status: ToolCallItem["status"];
  startTimestampMs?: number | null;
  resultTimestampMs?: number | null;
  nowMs: number;
}

/**
 * The command's elapsed time: provider-reported runtime when present, the
 * request→result message-time delta as an approximate fallback, or the
 * still-growing elapsed for pending / backgrounded-running commands.
 * Contract: topics/provider-output-contract.md § Command execution metadata.
 */
export function computeCommandElapsed(
  params: CommandElapsedParams,
): CommandElapsed | null {
  const {
    toolInput,
    structuredResult,
    status,
    startTimestampMs,
    resultTimestampMs,
    nowMs,
  } = params;
  const backgroundStatus =
    toolInput && typeof toolInput === "object"
      ? (toolInput as Record<string, unknown>)._backgroundTaskStatus
      : undefined;

  if (status === "pending" || backgroundStatus === "running") {
    return typeof startTimestampMs === "number"
      ? { seconds: (nowMs - startTimestampMs) / 1000, kind: "running" }
      : null;
  }

  const meta = getCommandResultMeta(structuredResult);
  if (meta.durationSeconds !== undefined) {
    return { seconds: meta.durationSeconds, kind: "reported" };
  }
  // A backgrounded command's result message is just the launch ack, so its
  // delta is not the command's runtime.
  if (backgroundStatus !== undefined) {
    return null;
  }
  if (
    typeof startTimestampMs === "number" &&
    typeof resultTimestampMs === "number" &&
    resultTimestampMs >= startTimestampMs
  ) {
    return {
      seconds: (resultTimestampMs - startTimestampMs) / 1000,
      kind: "approximate",
    };
  }
  return null;
}

/** Tooltip for the Ran/Running label. Computed on hover so a running
 * command's elapsed time is fresh without re-rendering the row. */
export function computeCommandElapsedTitle(
  params: CommandElapsedParams,
): string | null {
  const elapsed = computeCommandElapsed(params);
  if (!elapsed) return null;
  const duration = formatCommandDuration(elapsed.seconds);
  if (elapsed.kind === "running") return `running for ${duration}`;
  return elapsed.kind === "reported" ? `took ${duration}` : `took ~${duration}`;
}
