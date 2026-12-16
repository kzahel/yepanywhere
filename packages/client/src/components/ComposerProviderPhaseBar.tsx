import type {
  ProviderWorkItem,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { useEffect, useId, useMemo, useState } from "react";
import { useMinuteNow } from "../hooks/useRelativeNow";
import { useI18n } from "../i18n";
import { formatBriefAge, formatClockTime } from "../lib/sessionAge";
import {
  type ComposerProviderPhase,
  deriveComposerProviderPhase,
  lastRenderItemMessageAtMs,
} from "../lib/sessionComposerProviderPhase";
import {
  lastUserVisibleOutputAtMs,
  msUntilQuiet,
  parseTimestampMs,
} from "../lib/sessionQuietStatus";
import styles from "./ComposerProviderPhaseBar.module.css";
import {
  SessionProviderPhaseMark,
  SessionProviderPhasePill,
} from "./SessionProviderPhase";
import { ButtonBase } from "./ui/Button";

export interface ComposerProviderPhaseBarProps {
  activityRenderItems: readonly RenderItem[];
  canStopOwnedProcess: boolean;
  /** Approval or question chrome owns the space above the composer. */
  hidden: boolean;
  ownsProcess: boolean;
  sessionLiveness: SessionLivenessSnapshot | null | undefined;
}

/**
 * The inbox's provider-phase mark and pill above the session composer,
 * naming what holds the session once it has been quiet for the shared
 * threshold. See topics/provider-wait-and-background-work.md.
 */
export function ComposerProviderPhaseBar({
  activityRenderItems,
  canStopOwnedProcess,
  hidden,
  ownsProcess,
  sessionLiveness,
}: ComposerProviderPhaseBarProps) {
  const providerPhase = useMemo(
    () =>
      hidden
        ? null
        : deriveComposerProviderPhase({
            liveness: sessionLiveness,
            ownsProcess,
            canStopOwnedProcess,
            items: activityRenderItems,
          }),
    [
      activityRenderItems,
      canStopOwnedProcess,
      hidden,
      ownsProcess,
      sessionLiveness,
    ],
  );
  const lastMessageAtMs = useMemo(
    () => lastRenderItemMessageAtMs(activityRenderItems),
    [activityRenderItems],
  );
  const lastOutputAtMs = providerPhase
    ? lastUserVisibleOutputAtMs({
        floorMs: parseTimestampMs(sessionLiveness?.lastStateChangeAt),
        lastMessageAtMs,
        liveness: sessionLiveness,
      })
    : null;
  // The output time whose quiet threshold the owned timeout reached.
  const [quietSinceMs, setQuietSinceMs] = useState<number | null>(null);
  const isQuiet =
    lastOutputAtMs !== null &&
    (quietSinceMs === lastOutputAtMs ||
      msUntilQuiet(lastOutputAtMs, Date.now()) === 0);

  useEffect(() => {
    if (lastOutputAtMs === null || isQuiet) return;
    const timeout = setTimeout(
      () => setQuietSinceMs(lastOutputAtMs),
      msUntilQuiet(lastOutputAtMs, Date.now()),
    );
    return () => clearTimeout(timeout);
  }, [isQuiet, lastOutputAtMs]);

  if (!providerPhase || !isQuiet) return null;
  return <ComposerProviderPhaseRow providerPhase={providerPhase} />;
}

function ComposerProviderPhaseRow({
  providerPhase,
}: {
  providerPhase: ComposerProviderPhase;
}) {
  const { t } = useI18n();
  // Ages in the pill and the list refresh on the shared minute clock.
  useMinuteNow();
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();
  const { phase, work } = providerPhase;
  const summary = (
    <>
      <span className={styles.mark} aria-hidden="true">
        <SessionProviderPhaseMark phase={phase} />
      </span>
      <span className={styles.lead}>
        {t(
          phase === "waiting"
            ? "composerProviderPhaseWaitingLead"
            : "composerProviderPhaseBackgroundLead",
        )}
      </span>
      <SessionProviderPhasePill providerPhase={providerPhase} />
    </>
  );
  return (
    <div className={styles.bar} data-composer-provider-phase={phase}>
      {work.length > 0 ? (
        <ButtonBase
          className={styles.summary}
          aria-expanded={expanded}
          aria-controls={detailsId}
          onClick={() => setExpanded((open) => !open)}
        >
          {summary}
          <svg
            className={styles.chevron}
            data-expanded={expanded || undefined}
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="m9 6 6 6-6 6" />
          </svg>
        </ButtonBase>
      ) : (
        <div className={styles.summary}>{summary}</div>
      )}
      {expanded && work.length > 0 && (
        <ul
          id={detailsId}
          className={styles.details}
          aria-label={t("composerProviderPhaseDetails")}
        >
          {work.map((item) => (
            <ComposerProviderWorkRow key={item.id} item={item} />
          ))}
        </ul>
      )}
    </div>
  );
}

function ComposerProviderWorkRow({ item }: { item: ProviderWorkItem }) {
  const { t } = useI18n();
  const wake = item.until ? formatClockTime(item.until) : null;
  const age = item.startedAt ? formatBriefAge(item.startedAt) : null;
  const time = wake
    ? t("sessionProviderPhaseWakesAt", { time: wake })
    : age
      ? t("composerProviderPhaseStartedAgo", {
          age: age === "0m" ? "<1m" : age,
        })
      : null;
  const schedule = item.schedule
    ? item.recurring
      ? t("processInfoWorkRecurring", { schedule: item.schedule })
      : item.schedule
    : null;
  return (
    <li className={styles.item}>
      <span className={styles.itemMeta}>
        {[time, item.kind, schedule].filter(Boolean).join(" · ")}
      </span>
      <span className={styles.itemLabel}>{item.label}</span>
      {item.command && item.command !== item.label && (
        <code className={styles.command}>{item.command}</code>
      )}
    </li>
  );
}
