import { useI18n } from "../i18n";
import { useSessionHasApp } from "../lib/sessionApps";
import { Badge } from "./ui/Badge";

/**
 * Compact sidebar rows' Apps badge. Its own component, so only rows that can
 * show it subscribe to the session app map.
 */
export function SessionAppBadge({ appKey }: { appKey: string }) {
  const { t } = useI18n();
  const hasSessionApp = useSessionHasApp(appKey);
  return hasSessionApp ? (
    <Badge size="small">{t("sessionRightPaneApps")}</Badge>
  ) : null;
}
