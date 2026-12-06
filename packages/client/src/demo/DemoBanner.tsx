import { Button, buttonClassName } from "../components/ui/Button";
import { useI18n } from "../i18n";
import styles from "./DemoBanner.module.css";

interface DemoBannerProps {
  onReset: () => void;
}

/** The demo's own strip above the real app shell; production never mounts it. */
export function DemoBanner({ onReset }: DemoBannerProps) {
  const { t } = useI18n();
  return (
    <aside
      className={styles.banner}
      aria-label={t("demoBannerAria")}
      data-demo-banner
    >
      <div className={styles.identity}>
        <span className={styles.dot} aria-hidden="true" />
        <span className={styles.label}>{t("demoBannerLabel")}</span>
        <span className={styles.detail}>· {t("demoBannerDetail")}</span>
      </div>
      <div className={styles.actions}>
        <Button
          size="small"
          variant="ghost"
          onClick={onReset}
          aria-label={t("demoBannerReset")}
        >
          <span className={styles.full}>{t("demoBannerReset")}</span>
          <span className={styles.short}>{t("demoBannerResetShort")}</span>
        </Button>
        <a
          className={buttonClassName({ size: "small", variant: "ghost" })}
          href="/"
          aria-label={t("demoBannerSite")}
        >
          <span className={styles.full}>{t("demoBannerSite")}</span>
          <span className={styles.short}>{t("demoBannerSiteShort")}</span>
        </a>
        <a
          className={buttonClassName({ size: "small", variant: "primary" })}
          href="/docs/getting-started"
          aria-label={t("demoBannerInstall")}
        >
          <span className={styles.full}>{t("demoBannerInstall")}</span>
          <span className={styles.short}>{t("demoBannerInstallShort")}</span>
        </a>
      </div>
    </aside>
  );
}
