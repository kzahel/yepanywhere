import { Switch } from "../../components/ui/Switch";
import { usePdfjsRendererSetting } from "../../hooks/usePdfjsRendererSetting";
import { useI18n } from "../../i18n";
import { duckDbPreview, useDuckDbPreview } from "../../lib/duckDbPreview";
import { SettingsItem } from "./SettingsItem";

export function FilePreviewSettings() {
  const { t } = useI18n();
  const { pdfjsRendererEnabled, setPdfjsRendererEnabled } =
    usePdfjsRendererSetting();
  const enabled = useDuckDbPreview();
  return (
    <>
      <SettingsItem
        label={t("appearancePdfjsRendererTitle")}
        description={t("appearancePdfjsRendererDescription")}
        keywords={["pdf", "pdf.js", "document", "viewer", "blocked"]}
      >
        <Switch
          checked={pdfjsRendererEnabled}
          onCheckedChange={setPdfjsRendererEnabled}
          aria-label={t("appearancePdfjsRendererTitle")}
        />
      </SettingsItem>
      <SettingsItem
        label={t("duckdbPreviewTitle")}
        description={t("duckdbPreviewDescription")}
        keywords={["database", "file", "tables"]}
      >
        <Switch
          checked={enabled}
          onCheckedChange={duckDbPreview.set}
          aria-label={t("duckdbPreviewTitle")}
        />
      </SettingsItem>
    </>
  );
}
