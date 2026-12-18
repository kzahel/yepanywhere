import { Link } from "react-router-dom";
import { useRemoteBasePath } from "../hooks/useRemoteBasePath";
import { useRouterDashboardSidebar } from "../hooks/useRouterDashboardSidebar";
import { useI18n } from "../i18n";
import styles from "./RouterDashboardShortcut.module.css";
import { buttonClassName } from "./ui/Button";
import { Switch } from "./ui/Switch";

export function RouterDashboardShortcut() {
  const { t } = useI18n();
  const basePath = useRemoteBasePath();
  const {
    routerDashboardSidebarEnabled,
    setRouterDashboardSidebarEnabled,
  } = useRouterDashboardSidebar();

  return (
    <div className={styles.shortcutRow}>
      <Link
        to={`${basePath}/routers`}
        className={buttonClassName({
          variant: "secondary",
          size: "small",
          className: styles.shortcutLink,
        })}
      >
        {t("routerOpenDashboard")}
      </Link>
      <Switch
        className={styles.shortcutToggle}
        checked={routerDashboardSidebarEnabled}
        onCheckedChange={setRouterDashboardSidebarEnabled}
        label={t("appearanceRouterSidebarTitle")}
      />
    </div>
  );
}
