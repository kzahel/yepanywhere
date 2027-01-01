import type { PermissionMode, ProviderName } from "@yep-anywhere/shared";
import { useToastContext } from "../contexts/ToastContext";
import { useI18n } from "../i18n";

/**
 * Wraps a permission mode picker's change handler. Choosing Auto for `agy`
 * also shows a passing note on its cost. In Auto, unlike Ask and Bypass,
 * `agy` 1.6.7 runs commands in its own sandbox, and the model usually finds
 * that out by a failed command that it then repeats outside
 * (topics/antigravity.md).
 */
export function usePermissionModeAdvisory(
  provider: ProviderName | null | undefined,
  onSelect: (mode: PermissionMode) => void,
): (mode: PermissionMode) => void {
  const { showToast } = useToastContext();
  const { t } = useI18n();
  return (mode) => {
    onSelect(mode);
    if (provider === "antigravity" && mode === "auto")
      showToast(t("modeAntigravityAutoAdvisory"), "info");
  };
}
