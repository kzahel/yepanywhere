import { getLogger } from "../logging/logger.js";
import type { Process } from "./Process.js";
import type { ProviderName } from "@yep-anywhere/shared";

/** Default in-turn stale threshold for providers with frequent heartbeat/tool events. */
const DEFAULT_STALE_IN_TURN_THRESHOLD_MS = 5 * 60 * 1000;
/** Codex sessions can be silent for long periods during backend retries/reconnects. */
const CODEX_STALE_IN_TURN_THRESHOLD_MS = 60 * 60 * 1000;
const LIVENESS_PROBE_REFRESH_MS = 60 * 1000;

function getStaleInTurnThresholdMs(provider: ProviderName): number {
  return provider === "codex" || provider === "codex-oss"
    ? CODEX_STALE_IN_TURN_THRESHOLD_MS
    : DEFAULT_STALE_IN_TURN_THRESHOLD_MS;
}

/**
 * Terminate processes stuck in "in-turn" with no SDK messages for too long.
 * This catches phantom processes where the underlying Claude process died
 * without the SDK iterator returning done or throwing.
 *
 * When process liveness checking is available (via spawn wrapper), use it to
 * distinguish "process died silently" from "process is busy with a long tool
 * call". Silence alone is not a termination signal; a turn may legitimately
 * run for hours.
 */
export function terminateStaleProcesses(processes: Iterable<Process>): void {
  const now = Date.now();

  for (const process of processes) {
    if (process.state.type !== "in-turn") continue;

    const staleThresholdMs = getStaleInTurnThresholdMs(process.provider);
    const silentMs = now - process.lastMessageTime.getTime();
    if (silentMs < staleThresholdMs) continue;

    // If we can check process liveness, only terminate actually-dead processes.
    // A long-running tool call (e.g., CI wait) will be silent but the process
    // is still alive — don't kill it.
    const alive = process.isProcessAlive;
    if (alive === true) {
      // Process is alive but silent — likely executing a long tool call. Skip.
      continue;
    }

    const log = getLogger();

    if (alive === undefined) {
      log.warn(
        {
          event: "stale_process_liveness_unknown",
          sessionId: process.sessionId,
          processId: process.id,
          projectId: process.projectId,
          provider: process.provider,
          silentMs,
          staleThresholdMs,
          startedAt: process.startedAt.toISOString(),
          lastMessageTime: process.lastMessageTime.toISOString(),
          livenessAvailable: false,
        },
        `Leaving long-silent process running without liveness check: ${process.sessionId} (no messages for ${Math.round(silentMs / 1000)}s)`,
      );
      continue;
    }

    // alive === false — process is confirmed dead
    log.warn(
      {
        event: "stale_process_dead",
        sessionId: process.sessionId,
        processId: process.id,
        projectId: process.projectId,
        provider: process.provider,
        silentMs,
        staleThresholdMs,
        startedAt: process.startedAt.toISOString(),
        lastMessageTime: process.lastMessageTime.toISOString(),
      },
      `Terminating dead process: ${process.sessionId} (exited, silent for ${Math.round(silentMs / 1000)}s)`,
    );

    process.terminate(
      `stale: no SDK messages for ${Math.round(silentMs / 1000)}s`,
    );
  }
}

/** Ask providers that have gone quiet mid-turn whether they are still working. */
export function probeLongSilentProcesses(
  processes: Iterable<Process>,
  isStopped: () => boolean,
): void {
  const now = new Date();
  const log = getLogger();

  for (const process of processes) {
    if (process.state.type !== "in-turn") {
      continue;
    }
    if (process.isTerminated || !process.canProbeLiveness) {
      continue;
    }

    const liveness = process.getLivenessSnapshot(now);
    if (
      liveness.derivedStatus !== "long-silent-unverified" &&
      liveness.derivedStatus !== "verified-waiting-provider"
    ) {
      continue;
    }

    const lastProbeAt = liveness.lastLivenessProbeAt
      ? Date.parse(liveness.lastLivenessProbeAt)
      : null;
    if (
      lastProbeAt !== null &&
      Number.isFinite(lastProbeAt) &&
      now.getTime() - lastProbeAt < LIVENESS_PROBE_REFRESH_MS
    ) {
      continue;
    }

    void process
      .probeLiveness()
      .then((probe) => {
        if (isStopped() || !probe) {
          return;
        }
        const event =
          process.state.type === "in-turn" && probe.status !== "active"
            ? "liveness_probe_attention"
            : "liveness_probe_completed";
        log.info(
          {
            event,
            sessionId: process.sessionId,
            processId: process.id,
            projectId: process.projectId,
            provider: process.provider,
            status: probe.status,
            source: probe.source,
            detail: probe.detail,
            checkedAt: probe.checkedAt.toISOString(),
          },
          "Completed active session liveness probe",
        );
      })
      .catch((error) => {
        log.warn(
          {
            event: "liveness_probe_failed",
            sessionId: process.sessionId,
            processId: process.id,
            projectId: process.projectId,
            provider: process.provider,
            error: error instanceof Error ? error.message : String(error),
          },
          "Active session liveness probe failed",
        );
      });
  }
}
