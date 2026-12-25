import type {
  ProviderRuntimeStatus,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";
import { useSyncExternalStore } from "react";
import {
  describeLivenessSummary,
  describeSessionLiveness,
  LAST_ACTIVITY_TEXT_PREFIX_THRESHOLD_MS,
} from "../components/composerToolbarStatus";
import type { ToolbarStatusControl } from "../components/ComposerToolbarStatusAges";
import type { useI18n } from "../i18n";
import {
  formatCompactRelativeAge,
  isStaleTimestamp,
  parseTimestampMs,
} from "../lib/messageAge";
import { describeProviderRuntimeStatus } from "../lib/providerRuntimeStatus";
import type { TranscriptPositionStore } from "../lib/transcriptPositionStore";
import type { SessionToolbarVisibility } from "./useSessionToolbarPresence";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

const subscribeToNoPositionStore = () => () => {};
const getNoPositionSnapshot = () => null;

/** Projects liveness, freshness and position into the status row's chips. */
export function useToolbarStatusControl({
  t,
  nowMs,
  toolbarVisibility,
  isCompactStatusMode,
  lastActivityAt,
  positionTimestampMs,
  positionTimestampStore,
  sessionLiveness,
  providerRuntimeStatus,
}: {
  t: ToolbarTranslate;
  nowMs: number;
  toolbarVisibility: SessionToolbarVisibility;
  isCompactStatusMode: boolean;
  lastActivityAt: string | null | undefined;
  positionTimestampMs: number | null | undefined;
  positionTimestampStore: TranscriptPositionStore | undefined;
  sessionLiveness: SessionLivenessSnapshot | null | undefined;
  providerRuntimeStatus: ProviderRuntimeStatus | undefined;
}): ToolbarStatusControl {
  const lastActivityMs = parseTimestampMs(lastActivityAt);
  const showLastActivityAge = isStaleTimestamp(lastActivityMs, nowMs);
  const lastActivityAgeMs =
    lastActivityMs === null ? null : nowMs - lastActivityMs;
  // Keep the long "Last activity 35m" prefix exclusive to the inline row.
  const statusFloats = isCompactStatusMode || !toolbarVisibility.sessionStatus;
  const showLastActivityPrefix =
    showLastActivityAge &&
    !statusFloats &&
    lastActivityAgeMs !== null &&
    lastActivityAgeMs >= LAST_ACTIVITY_TEXT_PREFIX_THRESHOLD_MS;
  const lastActivityIsPast =
    showLastActivityAge &&
    !showLastActivityPrefix &&
    lastActivityMs !== null &&
    formatCompactRelativeAge(lastActivityMs, nowMs) !== "now";
  const storedPositionTimestampMs = useSyncExternalStore(
    positionTimestampStore?.subscribe ?? subscribeToNoPositionStore,
    positionTimestampStore?.getSnapshot ?? getNoPositionSnapshot,
    positionTimestampStore?.getSnapshot ?? getNoPositionSnapshot,
  );
  const effectivePositionTimestampMs = positionTimestampStore
    ? storedPositionTimestampMs
    : positionTimestampMs;
  const positionAgeLabel =
    effectivePositionTimestampMs === null ||
    effectivePositionTimestampMs === undefined
      ? null
      : formatCompactRelativeAge(effectivePositionTimestampMs, nowMs);
  const lastActivityAgeLabel =
    lastActivityMs === null
      ? null
      : formatCompactRelativeAge(lastActivityMs, nowMs);
  // Age *content* independent of the sessionStatus toggle. The compact
  // "float over the composer" presentation reuses these so width-constrained
  // clients (mobile defaults sessionStatus off) still get the ages; the
  // sessionStatus toggle gates only the inline row + liveness chip.
  // "at N ago" stays follow-mode-safe: positionTimestampMs is null at the
  // scroll bottom (MessageList), so hasPositionAge is false in follow mode.
  // A current position ("now") always counts as duplicating the session
  // freshness, even when the freshness label is missing or suppressed as
  // current, so it never earns a chip.
  const hasPositionAge =
    effectivePositionTimestampMs !== null &&
    effectivePositionTimestampMs !== undefined &&
    positionAgeLabel !== null &&
    positionAgeLabel !== "now" &&
    positionAgeLabel !== lastActivityAgeLabel;
  const showPositionTimestamp =
    toolbarVisibility.sessionStatus && hasPositionAge;
  const livenessDisplay = sessionLiveness
    ? describeSessionLiveness(sessionLiveness, t)
    : null;
  const providerRuntimeDisplay = describeProviderRuntimeStatus(
    providerRuntimeStatus ?? null,
    t,
  );
  const showLivenessChip =
    toolbarVisibility.sessionStatus &&
    !providerRuntimeDisplay &&
    !!livenessDisplay &&
    !(
      showLastActivityAge &&
      (isCompactStatusMode ||
        livenessDisplay.tone === "ok" ||
        livenessDisplay.tone === "muted")
    );
  const livenessSummary = livenessDisplay
    ? describeLivenessSummary(t, livenessDisplay, nowMs)
    : null;
  const hasLastActivityAge = showLastActivityAge;
  const showLastActivityChip =
    toolbarVisibility.sessionStatus && hasLastActivityAge;
  const showToolbarStatus =
    showLivenessChip || showLastActivityChip || showPositionTimestamp;

  return {
    showToolbarStatus,
    showLivenessChip,
    livenessDisplay,
    livenessSummary,
    providerRuntimeDisplay,
    nowMs,
    showLastActivityChip,
    showLastActivityPrefix,
    lastActivityMs,
    lastActivityIsPast,
    positionTimestampMs: effectivePositionTimestampMs ?? null,
    showPositionTimestamp,
    hasPositionAge,
    hasLastActivityAge,
  };
}
