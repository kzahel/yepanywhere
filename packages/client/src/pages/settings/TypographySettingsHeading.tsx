import { useState } from "react";
import { CopyTextButton } from "../../components/ui/CopyTextButton";
import { Textarea } from "../../components/ui/Field";
import { useI18n } from "../../i18n";
import {
  captureBrowserSettings,
  TYPOGRAPHY_SETTINGS_KEYS,
} from "../../lib/browserSettingsBackup";
import { formatClientSettingsDocument } from "../../lib/clientSettingsClipboard";
import styles from "./SettingsRows.module.css";

function copyText() {
  return formatClientSettingsDocument(
    captureBrowserSettings(window.localStorage, TYPOGRAPHY_SETTINGS_KEYS),
    window.location.host,
    new Date(),
    TYPOGRAPHY_SETTINGS_KEYS,
  );
}

export function TypographySettingsHeading() {
  const { t } = useI18n();
  const [manual, setManual] = useState<string | null>(null);
  return (
    <div className={styles.itemInfo} data-settings-info>
      <div className={styles.itemActions}>
        <strong>{t("appearanceOutputTypographyTitle")}</strong>
        <CopyTextButton
          label={t("settingsClipboardCopyTypography")}
          copiedLabel={t("settingsClipboardTypographyCopied")}
          text={copyText}
          onClick={() => setManual(null)}
          onCopyFailed={setManual}
        />
      </div>
      {manual !== null && (
        <>
          <span role="status">{t("settingsClipboardCopyManually")}</span>
          <Textarea
            mono
            aria-label={t("settingsClipboardCopyFieldLabel")}
            value={manual}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
          />
        </>
      )}
    </div>
  );
}
