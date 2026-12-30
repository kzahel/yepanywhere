import { useState } from "react";
import { Switch } from "../../components/ui/Switch";
import { useI18n } from "../../i18n";
import { SettingsItem } from "./SettingsItem";

/** Whether messages steered together go as one turn or each by itself. */
export function CombineSteeredMessagesSetting({
  saved,
  onSave,
}: {
  saved: boolean | undefined;
  onSave: (next: boolean) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const [saving, setSaving] = useState<boolean | null>(null);
  return (
    <SettingsItem
      shared
      as="label"
      label={t("messageDeliveryCombineSteeredTitle")}
      description={t("messageDeliveryCombineSteeredDescription")}
      doc="topics/queued-messages.md#steering-queued-messages"
    >
      <Switch
        checked={saving ?? saved ?? false}
        onCheckedChange={(next) => {
          setSaving(next);
          // A failure is surfaced via the settings hook's error state.
          void onSave(next)
            .catch(() => {})
            .finally(() => setSaving(null));
        }}
        aria-label={t("messageDeliveryCombineSteeredTitle")}
      />
    </SettingsItem>
  );
}
