import { useI18n } from "../i18n";
import {
  formatMediaProgressLabel,
  type MediaDownloadProgress as MediaDownloadProgressData,
  mediaProgressPercent,
} from "../lib/mediaDownloadProgress";
import styles from "./MediaDownloadProgress.module.css";

export type { MediaDownloadProgressData };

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
