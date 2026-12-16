import type { DevManualRestartNotice } from "@yep-anywhere/shared/safe-restart";
import { useI18n } from "../i18n";

export function DevManualRestartText({
  notice,
  showHint = false,
}: {
  notice: DevManualRestartNotice;
  showHint?: boolean;
}) {
  const { t } = useI18n();
  const wrapperChanged = notice.components.includes("wrapper");
  const hostChanged = notice.components.includes("provider-host");
  const summary = t(
    wrapperChanged && hostChanged
      ? "developmentManualRestartBoth"
      : hostChanged
        ? "developmentManualRestartHost"
        : "developmentManualRestartWrapper",
  );
  if (!showHint) return t("reloadBannerManualRestart", { summary });

  const hint = t(
    !hostChanged || notice.ownership === "wrapper"
      ? "developmentManualRestartLauncherHint"
      : wrapperChanged
        ? "developmentManualRestartExternalAndWrapperHint"
        : "developmentManualRestartExternalHint",
  );
  return `${summary} ${hint}`;
}
