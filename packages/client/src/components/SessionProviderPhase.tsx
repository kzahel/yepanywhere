import type { SessionProviderPhase } from "@yep-anywhere/shared";
import { useI18n } from "../i18n";
import { useMinuteNow } from "../hooks/useRelativeNow";
import { longSilentCommandAge } from "../lib/providerWorkSilence";
import { formatBriefAge, formatClockTime } from "../lib/sessionAge";
import styles from "./SessionProviderPhase.module.css";
import { ThinkingIndicator } from "./ThinkingIndicator";
import { Badge } from "./ui/Badge";

/**
 * The row mark before an active session's title: the pulsing dot while the
 * provider generates, an orange ring while its turn waits on recorded work,
 * and a gray ring while background work holds an ended turn.
 */
export function SessionProviderPhaseMark({
  phase,
}: {
  phase: SessionProviderPhase["phase"] | undefined;
}) {
  const { t } = useI18n();
  if (phase !== "waiting" && phase !== "background") {
    return <ThinkingIndicator />;
  }
  return (
    <span
      className={styles.ring}
      data-phase={phase}
      role="img"
      aria-label={t(
        phase === "waiting"
          ? "sessionProviderPhaseWaiting"
          : "sessionProviderPhaseBackground",
      )}
    />
  );
}

interface SessionProviderPhasePillProps {
  providerPhase: SessionProviderPhase;
  showTooltip?: boolean;
}

/**
 * The meta-line pill naming what a waiting or background session holds.
 * Times lead the label so they remain visible when space is tight.
 */
export function SessionProviderPhasePill(props: SessionProviderPhasePillProps) {
  // Generating rows hold no work, so they need no clock.
  return props.providerPhase.phase === "generating" ? null : (
    <HeldWorkPill {...props} />
  );
}

function HeldWorkPill({
  providerPhase,
  showTooltip = true,
}: SessionProviderPhasePillProps) {
  const { t } = useI18n();
  // A silent command sends no event as it crosses the warning threshold.
  useMinuteNow();
  const work = providerPhase.work ?? [];
  const count = providerPhase.workCount ?? work.length;
  // A command that went quiet matters more than whatever is listed first.
  const silent = work.find((item) => longSilentCommandAge(item) !== null);
  const silentAge = silent ? longSilentCommandAge(silent) : null;
  const shown = silent ?? work[0];
  let text: string;
  if (!shown) {
    text = t("sessionProviderPhaseBackgroundWork");
  } else {
    const wake = shown.until ? formatClockTime(shown.until) : null;
    const age = shown.startedAt ? formatBriefAge(shown.startedAt) : null;
    const sleeping = shown.kind === "sleep" && wake;
    text = [
      silentAge
        ? t("providerWorkSilentFor", { age: silentAge })
        : sleeping
          ? t("sessionProviderPhaseSleepingUntil", { time: wake })
          : wake
            ? t("sessionProviderPhaseWakesAt", { time: wake })
            : age === "0m"
              ? null
              : age,
      count > 1 ? t("sessionProviderPhaseTaskCount", { count }) : null,
      sleeping ? null : shown.label,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const extraCommand =
    shown?.command && shown.command !== shown.label ? shown.command : null;
  const tooltip = [
    text,
    extraCommand,
    silentAge ? t("providerWorkSilentTooltip", { age: silentAge }) : null,
  ]
    .filter(Boolean)
    .join("\n");
  const waiting = providerPhase.phase === "waiting";
  return (
    <Badge
      palette={
        waiting && !silentAge
          ? {
              color: "var(--thinking-color)",
              soft: "color-mix(in srgb, var(--thinking-color) 12%, transparent)",
            }
          : undefined
      }
      tone={silentAge ? "warning" : waiting ? "info" : "neutral"}
      size="small"
      className={styles.pill}
      data-phase={providerPhase.phase}
      data-provider-phase-pill=""
      tooltip={showTooltip ? tooltip : undefined}
    >
      <span className={styles.pillText}>{text}</span>
    </Badge>
  );
}
