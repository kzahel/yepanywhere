import { useSecondNow } from "../hooks/useRelativeNow";
import { type TimedAccess, isAccessOpen } from "../hooks/useTimedAccess";
import { useI18n } from "../i18n";
import { ENDING_SOON_MS, formatRemaining } from "../lib/timedAccessTime";
import { ButtonBase } from "./ui/Button";
import styles from "./TimedAccessChip.module.css";

/** The access nearest to needing the user, with its remaining time. */
export function TimedAccessChip({ access }: { access: TimedAccess }) {
  const { t } = useI18n();
  const { accesses, panelOpen, setPanelOpen } = access;
  const now = useSecondNow(accesses.length > 0);
  if (accesses.length === 0) return null;
  const asking = accesses.find(
    (item) => item.request && !isAccessOpen(item, now),
  );
  const closing = accesses
    .filter((item) => isAccessOpen(item, now) && item.expiresAt !== null)
    .sort((a, b) => (a.expiresAt ?? 0) - (b.expiresAt ?? 0))[0];
  const openItem = closing ?? accesses.find((item) => isAccessOpen(item, now));
  const shown = asking ?? openItem ?? accesses[0];
  if (!shown) return null;
  const remaining = shown.expiresAt === null ? null : shown.expiresAt - now;
  const open = isAccessOpen(shown, now);
  const state = asking
    ? "asking"
    : !open
      ? "closed"
      : remaining !== null && remaining < ENDING_SOON_MS
        ? "ending"
        : "open";
  const text =
    open && remaining !== null
      ? formatRemaining(remaining)
      : t(
          open
            ? "timedAccessOpen"
            : asking
              ? "timedAccessAsking"
              : "timedAccessClosed",
        );
  return (
    <ButtonBase
      className={styles.chip}
      data-access-state={state}
      data-testid="timed-access-chip"
      aria-expanded={panelOpen}
      aria-label={t("timedAccessChipLabel", { name: shown.label, state: text })}
      title={t("timedAccessChipLabel", { name: shown.label, state: text })}
      onClick={() => setPanelOpen(!panelOpen)}
    >
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
      >
        <rect x="4" y="11" width="16" height="10" rx="2" />
        <path
          d={open ? "M8 11V7a4 4 0 0 1 7.5-2" : "M8 11V7a4 4 0 0 1 8 0v4"}
        />
      </svg>
      <span className={styles.name}>{shown.label}</span>
      <span className={styles.time}>{text}</span>
    </ButtonBase>
  );
}
