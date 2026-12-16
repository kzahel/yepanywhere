import type { SessionProviderPhase } from "@yep-anywhere/shared";
import { useI18n } from "../i18n";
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

/**
 * The meta-line pill naming what a waiting or background session holds.
 * Times lead the label so they remain visible when space is tight.
 */
export function SessionProviderPhasePill({
  providerPhase,
  showTooltip = true,
}: {
  providerPhase: SessionProviderPhase;
  showTooltip?: boolean;
}) {
  const { t } = useI18n();
  if (providerPhase.phase === "generating") return null;
  const [first] = providerPhase.work ?? [];
  const count = providerPhase.workCount ?? providerPhase.work?.length ?? 0;
  let text: string;
  if (!first) {
    text = t("sessionProviderPhaseBackgroundWork");
  } else {
    const wake = first.until ? formatClockTime(first.until) : null;
    const age = first.startedAt ? formatBriefAge(first.startedAt) : null;
    const sleeping = first.kind === "sleep" && wake;
    text = [
      sleeping
        ? t("sessionProviderPhaseSleepingUntil", { time: wake })
        : wake
          ? t("sessionProviderPhaseWakesAt", { time: wake })
          : age === "0m"
            ? null
            : age,
      count > 1 ? t("sessionProviderPhaseTaskCount", { count }) : null,
      sleeping ? null : first.label,
    ]
      .filter(Boolean)
      .join(" · ");
  }
  const extraCommand = first?.command && first.command !== first.label;
  const tooltip = extraCommand ? `${text}\n${first.command}` : text;
  return (
    <Badge
      palette={
        providerPhase.phase === "waiting"
          ? {
              color: "var(--thinking-color)",
              soft: "color-mix(in srgb, var(--thinking-color) 12%, transparent)",
            }
          : undefined
      }
      tone={providerPhase.phase === "waiting" ? "info" : "neutral"}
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
