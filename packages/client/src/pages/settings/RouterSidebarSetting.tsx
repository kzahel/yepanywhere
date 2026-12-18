import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import { Switch } from "../../components/ui/Switch";
import { useActingPrincipal } from "../../hooks/useActingPrincipal";
import { useRouterDashboardSidebar } from "../../hooks/useRouterDashboardSidebar";
import { useVersion } from "../../hooks/useVersion";
import { useI18n } from "../../i18n";
import { SettingsItem } from "./SettingsItem";

export function RouterSidebarSetting() {
  const { t } = useI18n();
  const { version } = useVersion();
  const { principal } = useActingPrincipal();
  const {
    routerDashboardSidebarEnabled,
    setRouterDashboardSidebarEnabled,
  } = useRouterDashboardSidebar();

  if (
    principal.username !== null ||
    !serverHasCapability(version, SERVER_CAPABILITIES.agentAuthRouter.name)
  ) {
    return null;
  }

  return (
    <SettingsItem
      label={t("appearanceRouterSidebarTitle")}
      description={t("appearanceRouterSidebarDescription")}
      keywords={["router", "AAR", "sidebar", "quota", "dashboard"]}
    >
      <Switch
        checked={routerDashboardSidebarEnabled}
        aria-label={t("appearanceRouterSidebarTitle")}
        onCheckedChange={setRouterDashboardSidebarEnabled}
      />
    </SettingsItem>
  );
}
