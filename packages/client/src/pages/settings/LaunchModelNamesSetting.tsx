import { ALL_PROVIDERS, type LaunchModelNames } from "@yep-anywhere/shared";
import { useState } from "react";
import { Button } from "../../components/ui/Button";
import { Field, Textarea } from "../../components/ui/Field";
import type { useServerSettings } from "../../hooks/useServerSettings";
import { useI18n } from "../../i18n";
import styles from "./LaunchModelNamesSetting.module.css";
import {
  formatLaunchModelNames,
  parseLaunchModelNamesText,
} from "./launchModelNamesText";
import rowsStyles from "./SettingsRows.module.css";
import { SettingsItem } from "./SettingsItem";

/** What short model names mean to the API, for a boss, a script or a person. */
export function LaunchModelNamesSetting({
  names,
  updateServerSetting,
}: {
  names: LaunchModelNames | undefined;
  updateServerSetting: ReturnType<typeof useServerSettings>["updateSetting"];
}) {
  const { t } = useI18n();
  const saved = formatLaunchModelNames(names);
  // Held only while it differs, so another client's save never replaces typing.
  const [draft, setDraft] = useState<string>();
  const [error, setError] = useState<string>();
  const [saving, setSaving] = useState(false);
  const text = draft ?? saved;
  const save = async () => {
    const parsed = parseLaunchModelNamesText(text);
    if ("badLine" in parsed) {
      setError(
        t("launchModelNamesInvalid", {
          line: parsed.badLine,
          providers: ALL_PROVIDERS.join(", "),
        }),
      );
      return;
    }
    setError(undefined);
    setSaving(true);
    try {
      await updateServerSetting("launchModelNames", parsed.names);
      setDraft((current) => (current === text ? undefined : current));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
    setSaving(false);
  };
  return (
    <SettingsItem
      shared
      as="form"
      label={t("launchModelNamesTitle")}
      description={t("launchModelNamesDescription")}
      keywords={["alias", "opus", "sol", "routing", "boss"]}
      layout="custom"
      className={styles.stacked}
      containerProps={{
        onSubmit: (event) => {
          event.preventDefault();
          if (text !== saved && !saving) void save();
        },
      }}
    >
      <div className={rowsStyles.itemInfo} data-settings-info>
        <strong>{t("launchModelNamesTitle")}</strong>
        <p>{t("launchModelNamesDescription")}</p>
      </div>
      <Field label={t("launchModelNamesField")} error={error}>
        <Textarea
          mono
          rows={4}
          spellCheck={false}
          autoCapitalize="none"
          placeholder={"fast = claude haiku\nsol = codex gpt-6.2-sol"}
          value={text}
          onChange={({ target }) =>
            // During a save, text typed back to the old value is still an edit.
            setDraft(
              target.value === saved && !saving ? undefined : target.value,
            )
          }
        />
      </Field>
      <Button
        variant="primary"
        type="submit"
        className={styles.save}
        disabled={text === saved || saving}
      >
        {t(saving ? "providersSaving" : "providersSave")}
      </Button>
    </SettingsItem>
  );
}
