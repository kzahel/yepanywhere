import type {
  ProviderChildSessionSummary,
  ProviderWorkItem,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";
import type { RenderItem } from "@yep-anywhere/shared/transcript/items";
import { useEffect, useId, useMemo, useState } from "react";
import { useMinuteNow } from "../hooks/useRelativeNow";
import { useI18n } from "../i18n";
import {
  commandTimeoutText,
  longSilentCommandAge,
} from "../lib/providerWorkSilence";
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
  /** Native subagents the rail below shows as running, left out here. */
  runningChildren?: readonly ProviderChildSessionSummary[];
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
  runningChildren,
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
            runningChildren,
          }),
    [
      activityRenderItems,
      canStopOwnedProcess,
      hidden,
      runningChildren,
      ownsProcess,
      sessionLiveness,
    ],
  );
  const showPhase = providerPhase !== null;
  const lastMessageAtMs = useMemo(
    () => (showPhase ? lastRenderItemMessageAtMs(activityRenderItems) : null),
    [showPhase, activityRenderItems],
  );

  if (!providerPhase) return null;
  return (
    <QuietProviderPhase
      key={providerPhase.phase}
      providerPhase={providerPhase}
      outputAtMs={lastUserVisibleOutputAtMs({
        floorMs: parseTimestampMs(sessionLiveness?.lastStateChangeAt),
        lastMessageAtMs,
        liveness: sessionLiveness,
      })}
    />
  );
}

function QuietProviderPhase({
  providerPhase,
  outputAtMs,
}: {
  providerPhase: ComposerProviderPhase;
  outputAtMs: number | null;
}) {
  const [observedAtMs] = useState(Date.now);
  const [checkedAtMs, setCheckedAtMs] = useState(observedAtMs);
  const lastOutputAtMs = outputAtMs ?? observedAtMs;
  const remainingMs = msUntilQuiet(lastOutputAtMs, checkedAtMs);

  useEffect(() => {
    if (remainingMs === 0) return;
    // A skewed timestamp can exceed the browser's maximum timeout delay.
    const timeout = setTimeout(
      () => setCheckedAtMs(Date.now()),
      Math.min(msUntilQuiet(lastOutputAtMs, Date.now()), 2_147_483_647),
    );
    return () => clearTimeout(timeout);
  }, [lastOutputAtMs, remainingMs]);

  return remainingMs === 0 ? (
    <ComposerProviderPhaseRow providerPhase={providerPhase} />
  ) : null;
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
      <SessionProviderPhasePill
        providerPhase={providerPhase}
        showTooltip={false}
      />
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
      {work.length > 0 && (
        <div
          id={detailsId}
          className={styles.details}
          role="region"
          aria-label={t("composerProviderPhaseDetails")}
          hidden={!expanded}
          // biome-ignore lint/a11y/noNoninteractiveTabindex: Users need keyboard access to the scroll region.
          tabIndex={0}
        >
          {expanded && (
            // biome-ignore lint/a11y/noRedundantRoles: Safari drops list semantics with list-style: none.
            <ul className={styles.workList} role="list">
              {work.map((item) => (
                <ComposerProviderWorkRow key={item.id} item={item} />
              ))}
            </ul>
          )}
        </div>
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
  const silentAge = longSilentCommandAge(item);
  return (
    <li className={styles.item}>
      <span className={styles.itemMeta}>
        {[time, item.kind, schedule, commandTimeoutText(item, t)]
          .filter(Boolean)
          .join(" · ")}
      </span>
      {silentAge && (
        <span className={styles.itemSilent}>
          {t("providerWorkPossiblyStuck", { age: silentAge })}
        </span>
      )}
      {item.command !== item.label && (
        <span className={styles.itemLabel}>{item.label}</span>
      )}
      {item.command && <code className={styles.command}>{item.command}</code>}
    </li>
  );
}
