import {
  COMPOSER_STEER_TAKES,
  type ComposerSteerTakes,
  resolveComposerSteerTakes,
} from "@yep-anywhere/shared";
import { useState } from "react";
import { Select } from "../../components/ui/Field";
import { useI18n } from "../../i18n";
import { SettingsItem } from "./SettingsItem";

/** Which queued messages a steer from the message box takes with it. */
export function ComposerSteerTakesSetting({
  saved,
  joinWindowSeconds,
  onSave,
}: {
  saved: ComposerSteerTakes | null | undefined;
  joinWindowSeconds: number;
  onSave: (next: ComposerSteerTakes) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [saving, setSaving] = useState<ComposerSteerTakes | null>(null);
  return (
    <SettingsItem
      shared
      label={t("messageDeliveryComposerSteerTakesTitle")}
      description={t("messageDeliveryComposerSteerTakesDescription")}
      doc="topics/queued-messages.md#steering-queued-messages"
    >
      <Select
        value={saving ?? resolveComposerSteerTakes(saved, joinWindowSeconds)}
        onChange={(event) => {
          const next = COMPOSER_STEER_TAKES.find(
            (choice) => choice === event.target.value,
          );
          if (!next) return;
          setSaving(next);
          // A failure is surfaced via the settings hook's error state.
          void onSave(next)
            .catch(() => {})
            .finally(() => setSaving(null));
        }}
        aria-label={t("messageDeliveryComposerSteerTakesTitle")}
      >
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
