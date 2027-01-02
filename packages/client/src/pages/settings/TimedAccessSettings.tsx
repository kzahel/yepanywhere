import {
  TIMED_ACCESS_LIMITS,
  type TimedAccessDefinition,
  type TimedAccessSettings as Settings,
  parseTimedAccessSettings,
} from "@yep-anywhere/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Banner } from "../../components/ui/Banner";
import { Button } from "../../components/ui/Button";
import { CopyTextButton } from "../../components/ui/CopyTextButton";
import { Field, Select, TextInput } from "../../components/ui/Field";
import { Switch } from "../../components/ui/Switch";
import { useCurrentSourceRuntime } from "../../contexts/SourceRuntimeContext";
import { useI18n } from "../../i18n";
import { SettingsItem } from "./SettingsItem";
import { useSettingsPaneTitle } from "./SettingsPaneTitleContext";
import rowsStyles from "./SettingsRows.module.css";
import { SettingsSection } from "./SettingsSection";
import { useSettingsUndoBaseline } from "./SettingsUndoContext";
import styles from "./TimedAccessSettings.module.css";

const SETTINGS_PATH = "/timed-access/settings";

interface Draft {
  enabled: boolean;
  accesses: { key: number; value: TimedAccessDefinition }[];
}

function newAccess(taken: readonly string[]): TimedAccessDefinition {
  let id = "server";
  for (let suffix = 2; taken.includes(id); suffix++) id = `server-${suffix}`;
  return {
    id,
    label: "",
    status: { kind: "command", command: "" },
    openCommand: "",
    codeDigits: 6,
    defaultHours: 8,
    maxHours: 12,
  };
}

function sshSnippet(id: string): string {
  return `Match originalhost ${id} exec "yepanywhere access wait ${id} --session-only"`;
}

function NumberField({
  label,
  value,
  min,
  max,
  onChange,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (value: number) => void;
}) {
  return (
    <Field label={label}>
      <TextInput
        type="number"
        min={min}
        max={max}
        value={Number.isNaN(value) ? "" : value}
        onChange={(event) => onChange(event.target.valueAsNumber)}
      />
    </Field>
  );
}

function AccessEditor({
  value,
  onChange,
  onRemove,
}: {
  value: TimedAccessDefinition;
  onChange: (value: TimedAccessDefinition) => void;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const set = (change: Partial<TimedAccessDefinition>) =>
    onChange({ ...value, ...change });
  const { status } = value;
  return (
    <fieldset className={styles.access}>
      <legend className={styles.legend}>
        {value.label || t("timedAccessNewName")}
      </legend>
      <div className={styles.pair}>
        <Field label={t("timedAccessNameLabel")}>
          <TextInput
            value={value.label}
            maxLength={TIMED_ACCESS_LIMITS.labelLength}
            onChange={(event) => set({ label: event.target.value })}
          />
        </Field>
        <Field label={t("timedAccessIdLabel")} hint={t("timedAccessIdHint")}>
          <TextInput
            mono
            value={value.id}
            maxLength={32}
            spellCheck={false}
            autoCapitalize="none"
            onChange={(event) =>
              set({
                id: event.target.value
                  .toLowerCase()
                  .replace(/[^a-z0-9-]/g, "-"),
              })
            }
          />
        </Field>
      </div>
      <Field
        label={t("timedAccessOpenCommandLabel")}
        hint={t("timedAccessOpenCommandHint")}
      >
        <TextInput
          mono
          value={value.openCommand}
          placeholder="ssh -fN -o NumberOfPasswordPrompts=1 my-server"
          spellCheck={false}
          autoCapitalize="none"
          onChange={(event) => set({ openCommand: event.target.value })}
        />
      </Field>
      <Field
        label={t("timedAccessCloseCommandLabel")}
        hint={t("timedAccessCloseCommandHint")}
      >
        <TextInput
          mono
          value={value.closeCommand ?? ""}
          placeholder="ssh -O exit my-server"
          spellCheck={false}
          autoCapitalize="none"
          onChange={(event) =>
            set({ closeCommand: event.target.value || undefined })
          }
        />
      </Field>
      <Field label={t("timedAccessStatusLabel")}>
        <Select
          value={status.kind}
          onChange={(event) =>
            set({
              status:
                event.target.value === "command"
                  ? { kind: "command", command: "" }
                  : { kind: "ssh-certificate", path: "" },
            })
          }
        >
          <option value="command">{t("timedAccessStatusCommand")}</option>
          <option value="ssh-certificate">
            {t("timedAccessStatusCertificate")}
          </option>
        </Select>
      </Field>
      {status.kind === "ssh-certificate" ? (
        <Field label={t("timedAccessCertificateLabel")}>
          <TextInput
            mono
            value={status.path}
            placeholder="~/.ssh/id_ed25519-cert.pub"
            spellCheck={false}
            autoCapitalize="none"
            onChange={(event) =>
              set({
                status: { kind: "ssh-certificate", path: event.target.value },
              })
            }
          />
        </Field>
      ) : (
        <Field
          label={t("timedAccessCheckLabel")}
          hint={t("timedAccessCheckHint")}
        >
          <TextInput
            mono
            value={status.command}
            placeholder="ssh -O check my-server"
            spellCheck={false}
            autoCapitalize="none"
            onChange={(event) =>
              set({ status: { kind: "command", command: event.target.value } })
            }
          />
        </Field>
      )}
      <div className={styles.triple}>
        <NumberField
          label={t("timedAccessDigitsLabel")}
          value={value.codeDigits}
          min={TIMED_ACCESS_LIMITS.minCodeDigits}
          max={TIMED_ACCESS_LIMITS.maxCodeDigits}
          onChange={(codeDigits) => set({ codeDigits })}
        />
        <NumberField
          label={t("timedAccessDefaultHoursLabel")}
          value={value.defaultHours}
          min={1}
          max={TIMED_ACCESS_LIMITS.maxHours}
          onChange={(defaultHours) => set({ defaultHours })}
        />
        <NumberField
          label={t("timedAccessMaxHoursLabel")}
          value={value.maxHours}
          min={1}
          max={TIMED_ACCESS_LIMITS.maxHours}
          onChange={(maxHours) => set({ maxHours })}
        />
      </div>
      <Field
        label={t("timedAccessVariableLabel")}
        hint={t("timedAccessVariableHint")}
      >
        <TextInput
          mono
          value={value.codeVariable ?? ""}
          placeholder="YEP_ACCESS_CODE"
          spellCheck={false}
          autoCapitalize="none"
          onChange={(event) =>
            set({ codeVariable: event.target.value || undefined })
          }
        />
      </Field>
      <div className={styles.snippet}>
        <p>{t("timedAccessSshHint")}</p>
        <code>{sshSnippet(value.id)}</code>
      </div>
      <div className={rowsStyles.itemActions}>
        <CopyTextButton
          text={sshSnippet(value.id)}
          label={t("timedAccessCopySsh")}
          copiedLabel={t("timedAccessCopied")}
          showTextLabel
        />
        <Button size="small" onClick={onRemove}>
          {t("timedAccessRemove")}
        </Button>
      </div>
    </fieldset>
  );
}

/** Accesses the user opens with a one-time code from any session page. */
export function TimedAccessSettings() {
  const { t } = useI18n();
  useSettingsPaneTitle(t("timedAccessTitle"));
  const { transport } = useCurrentSourceRuntime();
  const nextKey = useRef(0);
  const [saved, setSaved] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Draft>({ enabled: false, accesses: [] });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const adopt = useCallback((settings: Settings) => {
    setSaved(settings);
    setDraft({
      enabled: settings.enabled,
      accesses: settings.accesses.map((value) => ({
        key: nextKey.current++,
        value,
      })),
    });
  }, []);

  useEffect(() => {
    let current = true;
    transport
      .fetch<Settings>(SETTINGS_PATH)
      .then((settings) => current && adopt(settings))
      .catch(() => current && setError(t("timedAccessLoadFailed")));
    return () => {
      current = false;
    };
  }, [transport, adopt, t]);

  const save = useCallback(
    async (settings: Settings) => {
      const parsed = parseTimedAccessSettings(settings);
      if (!parsed.ok) {
        setError(t("timedAccessIncomplete", { reason: parsed.error }));
        return;
      }
      setSaving(true);
      setError(null);
      try {
        adopt(
          await transport.fetch<Settings>(SETTINGS_PATH, {
            method: "PUT",
            body: JSON.stringify(parsed.settings),
          }),
        );
      } catch {
        setError(t("timedAccessSaveFailed"));
      } finally {
        setSaving(false);
      }
    },
    [transport, adopt, t],
  );

  const edited = useMemo<Settings>(
    () => ({
      enabled: draft.enabled,
      accesses: draft.accesses.map(({ value }) => value),
    }),
    [draft],
  );
  const changed = saved && JSON.stringify(saved) !== JSON.stringify(edited);
  useSettingsUndoBaseline(saved ? edited : null, save);

  const replace = (key: number, value: TimedAccessDefinition) =>
    setDraft((current) => ({
      ...current,
      accesses: current.accesses.map((item) =>
        item.key === key ? { key, value } : item,
      ),
    }));

  return (
    <SettingsSection
      shared
      description={t("timedAccessSettingsDescription")}
      doc={{
        path: "site/src/content/docs/timed-access.md",
        label: "setting up timed access",
      }}
      keywords={["ssh", "totp", "2fa", "one-time code", "certificate"]}
      onSubmit={(event) => {
        event.preventDefault();
        if (changed && !saving) void save(edited);
      }}
    >
      <div className={rowsStyles.group} data-settings-group>
        <SettingsItem
          label={t("timedAccessEnableTitle")}
          description={t("timedAccessEnableDescription")}
        >
          <Switch
            checked={draft.enabled}
            disabled={!saved || saving}
            aria-label={t("timedAccessEnableTitle")}
            onCheckedChange={(enabled) =>
              setDraft((current) => ({ ...current, enabled }))
            }
          />
        </SettingsItem>
      </div>
      {draft.accesses.map(({ key, value }) => (
        <AccessEditor
          key={key}
          value={value}
          onChange={(next) => replace(key, next)}
          onRemove={() =>
            setDraft((current) => ({
              ...current,
              accesses: current.accesses.filter((item) => item.key !== key),
            }))
          }
        />
      ))}
      {error && <Banner tone="error">{error}</Banner>}
      <div className={rowsStyles.itemActions}>
        <Button
          disabled={
            !saved || draft.accesses.length >= TIMED_ACCESS_LIMITS.accesses
          }
          onClick={() =>
            setDraft((current) => ({
              ...current,
              accesses: [
                ...current.accesses,
                {
                  key: nextKey.current++,
                  value: newAccess(
                    current.accesses.map((item) => item.value.id),
                  ),
                },
              ],
            }))
          }
        >
          {t("timedAccessAdd")}
        </Button>
        <Button variant="primary" type="submit" disabled={!changed || saving}>
          {saving ? t("providersSaving") : t("providersSave")}
        </Button>
      </div>
    </SettingsSection>
  );
}
