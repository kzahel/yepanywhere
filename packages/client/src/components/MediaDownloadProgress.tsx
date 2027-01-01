import { useI18n } from "../i18n";
import styles from "./MediaDownloadProgress.module.css";

export interface MediaDownloadProgressData {
  loaded: number;
  /** `null` while the sender has not said how long the file is. */
  total: number | null;
}

const BYTE_UNITS = ["B", "KB", "MB", "GB"] as const;

function byteUnitIndex(bytes: number): number {
  let index = 0;
  while (index < BYTE_UNITS.length - 1 && bytes >= 1024 ** (index + 1)) {
    index += 1;
  }
  return index;
}

/** One decimal from megabytes up, where it is what shows a transfer moving. */
function bytesInUnit(bytes: number, unit: number): string {
  const value = bytes / 1024 ** unit;
  return unit >= 2 ? value.toFixed(1) : String(Math.round(value));
}

export function formatMediaBytes(bytes: number): string {
  const unit = byteUnitIndex(bytes);
  return `${bytesInUnit(bytes, unit)} ${BYTE_UNITS[unit]}`;
}

function mediaProgressPercent({
  loaded,
  total,
}: MediaDownloadProgressData): number | null {
  if (total === null || total <= 0) return null;
  return Math.min(100, Math.max(0, Math.round((loaded / total) * 100)));
}

/** "4.2 / 18.6 MB", both in the total's unit, or "4.2 MB" without a total. */
function formatTransferredBytes({
  loaded,
  total,
}: MediaDownloadProgressData): string {
  if (total === null || total <= 0) return formatMediaBytes(loaded);
  const unit = byteUnitIndex(total);
  return `${bytesInUnit(loaded, unit)} / ${formatMediaBytes(total)}`;
}

/** "4.2 / 18.6 MB (23%)", or "4.2 MB" when the total is unknown. */
export function formatMediaProgressLabel(
  progress: MediaDownloadProgressData,
): string {
  const percent = mediaProgressPercent(progress);
  const bytes = formatTransferredBytes(progress);
  return percent === null ? bytes : `${bytes} (${percent}%)`;
}

/**
 * "4.2 / 18.6 MB · 23%", for status text that supplies its own parentheses.
 * `null` until there is something to report.
 */
export function formatMediaProgressSummary(
  progress: MediaDownloadProgressData | null | undefined,
): string | null {
  if (!progress) return null;
  const percent = mediaProgressPercent(progress);
  if (percent === null && progress.loaded <= 0) return null;
  const bytes = formatTransferredBytes(progress);
  return percent === null ? bytes : `${bytes} · ${percent}%`;
}

export function MediaDownloadProgress({
  label,
  progress,
}: {
  /** What is loading, such as "Loading clip.mp4…". */
  label?: string;
  /** `null` before the first byte arrives. */
  progress: MediaDownloadProgressData | null;
}) {
  const { t } = useI18n();
  const percent = progress ? mediaProgressPercent(progress) : null;
  const bytes =
    progress && (percent !== null || progress.loaded > 0)
      ? formatMediaProgressLabel(progress)
      : null;
  return (
    <div className={styles.progress}>
      {label ? <span className={styles.label}>{label}</span> : null}
      <div
        className={styles.track}
        role="progressbar"
        aria-label={label ?? t("mediaDownloadProgress")}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
        aria-valuetext={bytes ?? undefined}
      >
        {percent === null ? (
          <div className={styles.indeterminate} />
        ) : (
          <div className={styles.fill} style={{ width: `${percent}%` }} />
        )}
      </div>
      {bytes ? <span className={styles.bytes}>{bytes}</span> : null}
    </div>
  );
}
