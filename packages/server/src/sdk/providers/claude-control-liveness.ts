import type { Query } from "@anthropic-ai/claude-agent-sdk";
import type { ProviderLivenessProbeResult } from "../types.js";

const CLAUDE_LIVENESS_PROBE_TIMEOUT_MS = 5000;
const CLAUDE_LIVENESS_PROBE_SOURCE = "claude:control/mcp_status";

/** Bound a control request to the Claude CLI, which may never answer. */
export async function withClaudeControlTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeout.unref?.();
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) {
      clearTimeout(timeout);
    }
  }
}

export async function probeClaudeControlLiveness(
  control: Pick<Query, "mcpServerStatus">,
  options?: {
    checkedAt?: Date;
    timeoutMs?: number;
    isProcessAlive?: () => boolean | undefined;
  },
): Promise<ProviderLivenessProbeResult> {
  const checkedAt = options?.checkedAt ?? new Date();
  const processAlive = options?.isProcessAlive?.();

  if (processAlive === false) {
    return {
      status: "unavailable",
      source: CLAUDE_LIVENESS_PROBE_SOURCE,
      checkedAt,
      detail: "Claude CLI process is not alive",
    };
  }

  try {
    await withClaudeControlTimeout(
      control.mcpServerStatus(),
      options?.timeoutMs ?? CLAUDE_LIVENESS_PROBE_TIMEOUT_MS,
      "Claude SDK control liveness probe",
    );
    return {
      status: "active",
      source: CLAUDE_LIVENESS_PROBE_SOURCE,
      checkedAt,
      detail:
        "Claude SDK control channel responded; direct turn status is not exposed",
    };
  } catch (error) {
    return {
      status: "error",
      source: CLAUDE_LIVENESS_PROBE_SOURCE,
      checkedAt,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
