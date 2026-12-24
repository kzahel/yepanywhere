import type { SessionQueuedClearloopProgress } from "@yep-anywhere/shared";
import { useSecondNow } from "../hooks/useRelativeNow";
import { useI18n } from "../i18n";
import { formatCompactRelativeAge } from "../lib/messageAge";
import type { ComposerTailLanePosition } from "../lib/sessionDetail/composerTail";

function formatQueuedAge(timestampMs: number, nowMs: number): string {
  const label = formatCompactRelativeAge(timestampMs, nowMs);
  return label === "now" ? "now" : `${label} ago`;
}

export function getDeferredMessageStatus({
  isPatient,
  lanePosition,
  timestampMs,
  nowMs,
}: {
  isPatient: boolean;
  lanePosition: ComposerTailLanePosition | undefined;
  timestampMs: number | null;
  nowMs: number;
}): string {
  if (isPatient) {
    const age =
      timestampMs !== null ? formatQueuedAge(timestampMs, nowMs) : null;
    const position =
      lanePosition?.patientIndex === undefined
        ? ""
        : lanePosition.patientIndex === 0
          ? "waiting"
          : `#${lanePosition.patientIndex + 1}`;
    const detail = [position, age].filter(Boolean).join(", ");
    return detail ? `Patient (${detail})` : "Patient queued";
  }

  const regularIndex = lanePosition?.regularIndex ?? 0;
  return regularIndex === 0
    ? "Queued (next regular)"
    : `Queued regular (#${regularIndex + 1})`;
}

/**
 * Client-side countdown to the next /clearloop rewind: the server publishes
 * the quiet anchor and window (topics/session-rewind.md), and this ticks once
 * a second locally; no server update drives the seconds.
 */
export function ClearloopCountdown({
  progress,
}: {
  progress: SessionQueuedClearloopProgress;
}) {
  const { t } = useI18n();
  const nowMs = useSecondNow();
  const quietSinceMs = progress.quietSince
    ? Date.parse(progress.quietSince)
    : Number.NaN;
  // A patient loop has already waited out its window; what it is waiting for
  // now is the rest of the project (topics/session-rewind.md § Patience).
  if (progress.projectBlockers?.length) {
    return (
      <>
        {t("clearloopWaitingForProject", {
          blockers: progress.projectBlockers.join(", "),
        })}
      </>
    );
  }
  if (Number.isNaN(quietSinceMs) || progress.windowSeconds === undefined) {
    return <>{t("clearloopWorking")}</>;
  }
  const remaining = Math.max(
    0,
    Math.ceil((quietSinceMs + progress.windowSeconds * 1000 - nowMs) / 1000),
  );
  return <>{t("clearloopCountdown", { seconds: String(remaining) })}</>;
}
