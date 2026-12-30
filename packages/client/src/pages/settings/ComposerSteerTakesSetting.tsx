import {
  COMPOSER_STEER_TAKES,
  type ComposerSteerTakes,
} from "@yep-anywhere/shared";
import { useState } from "react";
import { Select } from "../../components/ui/Field";
import { useI18n } from "../../i18n";
import { SettingsItem } from "./SettingsItem";

/** Which queued messages a steer from the message box takes with it. */
export function ComposerSteerTakesSetting({
  saved,
  onSave,
}: {
  saved: ComposerSteerTakes | null | undefined;
  /** Null follows the batch window. */
  onSave: (next: ComposerSteerTakes | null) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [saving, setSaving] = useState<ComposerSteerTakes | "auto" | null>(
    null,
  );
  return (
    <SettingsItem
      shared
      label={t("messageDeliveryComposerSteerTakesTitle")}
      description={t("messageDeliveryComposerSteerTakesDescription")}
      doc="topics/queued-messages.md#steering-queued-messages"
    >
      <Select
        value={saving ?? saved ?? "auto"}
        onChange={(event) => {
          const next = COMPOSER_STEER_TAKES.find(
            (choice) => choice === event.target.value,
          );
          setSaving(next ?? "auto");
          // A failure is surfaced via the settings hook's error state.
          void onSave(next ?? null)
            .catch(() => {})
            .finally(() => setSaving(null));
        }}
        aria-label={t("messageDeliveryComposerSteerTakesTitle")}
      >
        <option value="auto">
          {t("messageDeliveryComposerSteerTakesAuto")}
        </option>
        <option value="none">
          {t("messageDeliveryComposerSteerTakesNone")}
        </option>
        <option value="regular">
          {t("messageDeliveryComposerSteerTakesRegular")}
        </option>
        <option value="all">{t("messageDeliveryComposerSteerTakesAll")}</option>
      </Select>
    </SettingsItem>
  );
}
