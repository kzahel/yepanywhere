import type {
  SafeRestartBlocker,
  SafeRestartPreservedWork,
  SafeRestartState,
} from "@yep-anywhere/shared/safe-restart";
import type { TranslationFn } from "../i18n";

function blockerCount(
  blockers: SafeRestartBlocker[],
  type: SafeRestartBlocker["type"],
): number {
  return blockers.find((blocker) => blocker.type === type)?.count ?? 0;
}

function preservedCount(
  preserved: SafeRestartPreservedWork[] | undefined,
  type: SafeRestartPreservedWork["type"],
): number {
  return preserved?.find((item) => item.type === type)?.count ?? 0;
}

const pluralSuffix = (count: number) => (count !== 1 ? "s" : "");

/** What a scheduled restart still waits for, or that it is ready. */
function waitingStatus(active: number, queued: number, t: TranslationFn) {
  if (active > 0 && queued > 0) {
    return t("reloadBannerSafeRestartWaitingActiveAndQueued", {
      activeCount: active,
      activeSuffix: pluralSuffix(active),
      queuedCount: queued,
      queuedSuffix: pluralSuffix(queued),
    });
  }
  if (active > 0) {
    return t("reloadBannerSafeRestartWaitingActive", {
      count: active,
      suffix: pluralSuffix(active),
    });
  }
  if (queued > 0) {
    return t("reloadBannerSafeRestartWaitingQueued", {
      count: queued,
      suffix: pluralSuffix(queued),
    });
  }
  return t("reloadBannerSafeRestartReady");
}

function compactWaitingStatus(
  active: number,
  queued: number,
  t: TranslationFn,
) {
  if (active > 0 && queued > 0) {
    return t("reloadBannerStatusActiveAndQueuedCompact", {
      activeCount: active,
      queuedCount: queued,
    });
  }
  if (active > 0)
    return t("reloadBannerStatusActiveCompact", { count: active });
  if (queued > 0)
    return t("reloadBannerStatusQueuedCompact", { count: queued });
  return t("reloadBannerSafeRestartReadyCompact");
}

/** What reloading now would interrupt. */
function interruptionWarning(active: number, queued: number, t: TranslationFn) {
  if (active > 0 && queued > 0) {
    return t("developmentInterruptedWarningActiveAndQueued", {
      activeCount: active,
      activeSuffix: pluralSuffix(active),
      queuedCount: queued,
      queuedSuffix: pluralSuffix(queued),
    });
  }
  if (queued > 0) {
    return t("developmentInterruptedWarningQueued", {
      count: queued,
      suffix: pluralSuffix(queued),
    });
  }
  return t("developmentInterruptedWarning", {
    count: active,
    suffix: active !== 1 ? "s " : " ",
  });
}

function compactInterruptionWarning(
  active: number,
  queued: number,
  t: TranslationFn,
) {
  if (active > 0 && queued > 0) {
    return t("reloadBannerStatusActiveAndQueuedCompact", {
      activeCount: active,
      queuedCount: queued,
    });
  }
  if (queued > 0)
    return t("reloadBannerStatusQueuedCompact", { count: queued });
  return t("reloadBannerStatusActiveCompact", { count: active });
}

/**
 * The banner's restart warning, in full and compact wording. A running or
 * scheduled safe restart reports its own progress; otherwise the warning says
 * what an immediate reload would interrupt.
 */
export function reloadBannerWarning({
  safeRestartState,
  hasScheduledRestart,
  interruptibleSessionCount,
  queuedSessionMessageCount,
  t,
}: {
  safeRestartState: SafeRestartState | undefined;
  hasScheduledRestart: boolean;
  interruptibleSessionCount: number;
  queuedSessionMessageCount: number;
  t: TranslationFn;
}): { detail: string; compact: string } {
  const blockers = safeRestartState?.blockers ?? [];
  const active = blockerCount(blockers, "active-sessions");
  const queued = blockerCount(blockers, "session-queue");
  const recovered = preservedCount(
    safeRestartState?.preserved,
    "recovered-session-queue",
  );
  let status: string;
  let compact: string;
  if (safeRestartState?.status === "restarting") {
    status = t("reloadBannerSafeRestartRestarting");
    compact = t("reloadBannerSafeRestartRestartingCompact");
  } else if (hasScheduledRestart) {
    status = waitingStatus(active, queued, t);
    compact = compactWaitingStatus(active, queued, t);
  } else {
    status = interruptionWarning(
      interruptibleSessionCount,
      queuedSessionMessageCount,
      t,
    );
    compact = compactInterruptionWarning(
      interruptibleSessionCount,
      queuedSessionMessageCount,
      t,
    );
  }
  const preserved =
    hasScheduledRestart && recovered > 0
      ? t("reloadBannerSafeRestartPreservedRecoveredQueue", {
          count: recovered,
          suffix: pluralSuffix(recovered),
        })
      : null;
  return { detail: preserved ? `${status} ${preserved}` : status, compact };
}
