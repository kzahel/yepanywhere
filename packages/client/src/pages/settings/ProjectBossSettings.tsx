import {
  DEFAULT_PROJECT_BOSS_PROMPTS,
  MAX_PROJECT_BOSS_PROMPT_LENGTH,
  type NewSessionDefaults,
  type PermissionMode,
  PROJECT_BOSS_PROMPT_KEYS,
  type ProjectBossPromptKey,
  type ProjectBossSettings as BossSettings,
  type ProviderName,
  type ProviderSessionDefaults,
  SERVER_CAPABILITIES,
  serverHasCapability,
  type ThinkingOption,
} from "@yep-anywhere/shared";
import { useEffect, useState } from "react";
import { Banner } from "../../components/ui/Banner";
import { Button } from "../../components/ui/Button";
import { Field, Select, Textarea } from "../../components/ui/Field";
import { Switch } from "../../components/ui/Switch";
import { getAvailableProviders, useProviders } from "../../hooks/useProviders";
import { useServerSettings } from "../../hooks/useServerSettings";
import { useVersion } from "../../hooks/useVersion";
import { useI18n } from "../../i18n";
import {
  getEffortLevelOptions,
  getThinkingModeOptions,
} from "../../lib/effortLevels";
import {
  parseThinkingOption,
  toThinkingOption,
} from "../../lib/newSessionOptions";
import { getPermissionModeOptions } from "../../lib/permissionModes";
import styles from "./ProjectBossSettings.module.css";
import rowsStyles from "./SettingsRows.module.css";
import { SettingsItem } from "./SettingsItem";
import { SettingsSection } from "./SettingsSection";

const PROMPT_LABELS = {
  start: "projectBossPromptStart",
  joined: "projectBossPromptJoined",
  left: "projectBossPromptLeft",
  ended: "projectBossPromptEnded",
} as const satisfies Record<ProjectBossPromptKey, string>;

const MODE_LABELS = {
  default: "modeDefaultLabel",
  acceptEdits: "modeAcceptEditsLabel",
  plan: "modePlanLabel",
  bypassPermissions: "modeBypassPermissionsLabel",
  auto: "modeAutoLabel",
} as const satisfies Record<PermissionMode, string>;

/** Boss sessions: whether they exist, what they start with and are told. */
export function ProjectBossSettings() {
  const { t } = useI18n();
  const { version } = useVersion();
  const { settings, updateSettings } = useServerSettings();
  const [error, setError] = useState<string>();
  if (
    !settings ||
    !serverHasCapability(version, SERVER_CAPABILITIES.projectBoss)
  )
    return null;
  const boss: BossSettings = settings.projectBoss ?? { enabled: false };
  const save = async (changes: Partial<BossSettings>) => {
    setError(undefined);
    try {
      await updateSettings({ projectBoss: { ...boss, ...changes } });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  return (
    <SettingsSection
      shared
      title={t("projectBossSettingsTitle")}
      description={t("projectBossSettingsDescription")}
      doc="topics/project-boss.md#contract"
      keywords={["orchestrator", "coordinator", "supervisor", "/boss"]}
    >
      <div className={rowsStyles.group} data-settings-group>
        <SettingsItem
          shared
          label={t("projectBossSettingsEnable")}
          description={t("projectBossSettingsEnableDescription")}
        >
          <Switch
            checked={boss.enabled}
            onCheckedChange={(enabled) => void save({ enabled })}
            aria-label={t("projectBossSettingsEnable")}
          />
        </SettingsItem>
        {boss.enabled && (
          <>
            <LaunchChoices
              launch={boss.launch}
              onChange={(launch) => void save({ launch })}
            />
            <Prompts
              saved={boss.prompts}
              onSave={(prompts) => save({ prompts })}
            />
          </>
        )}
      </div>
      {error && <Banner tone="error">{error}</Banner>}
    </SettingsSection>
  );
}

function LaunchChoices({
  launch,
  onChange,
}: {
  launch: NewSessionDefaults | undefined;
  onChange: (launch: NewSessionDefaults | undefined) => void;
}) {
  const { t } = useI18n();
  const { providers } = useProviders();
  const provider = providers.find(({ name }) => name === launch?.provider);
  const own: ProviderSessionDefaults =
    (launch?.provider && launch.providers?.[launch.provider]) || {};
  const models = provider?.models ?? [];
  const model = models.find(({ id }) => id === own.model);
  const effortOptions = getEffortLevelOptions({
    provider,
    model,
    translate: t,
  });
  const thinkingModes = getThinkingModeOptions({
    provider,
    model,
    effortOptions,
  });
  const choose = (choices: ProviderSessionDefaults) => {
    if (!launch?.provider) return;
    onChange({
      ...launch,
      providers: { [launch.provider]: { ...own, ...choices } },
    });
  };
  const usual = <option value="">{t("projectBossLaunchUsual")}</option>;
  const available = getAvailableProviders(providers);
  const thinking = own.thinkingMode
    ? toThinkingOption(own.thinkingMode, own.effortLevel ?? "high")
    : "";
  return (
    <SettingsItem
      shared
      label={t("projectBossLaunchTitle")}
      description={t("projectBossLaunchDescription")}
      layout="custom"
      className={styles.stacked}
    >
      <div className={rowsStyles.itemInfo} data-settings-info>
        <strong>{t("projectBossLaunchTitle")}</strong>
        <p>{t("projectBossLaunchDescription")}</p>
      </div>
      <div className={styles.choices}>
        <Field label={t("projectBossLaunchProvider")}>
          <Select
            value={launch?.provider ?? ""}
            onChange={({ target }) =>
              onChange(
                target.value
                  ? {
                      provider: target.value as ProviderName,
                      permissionMode: launch?.permissionMode,
                    }
                  : undefined,
              )
            }
          >
            <option value="">{t("projectBossLaunchAsk")}</option>
            {available.map(({ name, displayName }) => (
              <option key={name} value={name}>
                {displayName}
              </option>
            ))}
            {launch?.provider &&
              !available.some(({ name }) => name === launch.provider) && (
                <option value={launch.provider}>{launch.provider}</option>
              )}
          </Select>
        </Field>
        {launch?.provider && (
          <>
            <Field label={t("projectBossLaunchModel")}>
              <Select
                value={own.model ?? ""}
                // Effort levels differ between models.
                onChange={({ target }) =>
                  choose({
                    model: target.value || undefined,
                    thinkingMode: undefined,
                    effortLevel: undefined,
                  })
                }
              >
                {usual}
                {models.map(({ id, name }) => (
                  <option key={id} value={id}>
                    {name}
                  </option>
                ))}
                {own.model && !model && (
                  <option value={own.model}>{own.model}</option>
                )}
              </Select>
            </Field>
            <Field label={t("projectBossLaunchThinking")}>
              <Select
                value={thinking}
                onChange={({ target }) => {
                  const next = target.value
                    ? parseThinkingOption(target.value as ThinkingOption)
                    : undefined;
                  choose({
                    thinkingMode: next?.mode,
                    effortLevel: next?.mode === "on" ? next.effort : undefined,
                  });
                }}
              >
                {usual}
                {thinkingModes.includes("off") && (
                  <option value="off">
                    {t("modelSettingsThinkingOffLabel")}
                  </option>
                )}
                {thinkingModes.includes("auto") && (
                  <option value="auto">
                    {t("modelSettingsThinkingAutoLabel")}
                  </option>
                )}
                {thinkingModes.includes("on") &&
                  effortOptions.map(({ value, label }) => (
                    <option key={value} value={toThinkingOption("on", value)}>
                      {label}
                    </option>
                  ))}
              </Select>
            </Field>
            {provider?.supportsPermissionMode !== false && (
              <Field label={t("projectBossLaunchPermissions")}>
                <Select
                  value={launch.permissionMode ?? ""}
                  onChange={({ target }) =>
                    onChange({
                      ...launch,
                      permissionMode:
                        (target.value as PermissionMode) || undefined,
                    })
                  }
                >
                  {usual}
                  {getPermissionModeOptions({ model: model ?? null }).map(
                    (mode) => (
                      <option key={mode} value={mode}>
                        {t(MODE_LABELS[mode])}
                      </option>
                    ),
                  )}
                </Select>
              </Field>
            )}
          </>
        )}
      </div>
    </SettingsItem>
  );
}

function Prompts({
  saved,
  onSave,
}: {
  saved: BossSettings["prompts"];
  onSave: (prompts: BossSettings["prompts"]) => Promise<void>;
}) {
  const { t } = useI18n();
  const [drafts, setDrafts] = useState(saved ?? {});
  const [saving, setSaving] = useState(false);
  useEffect(() => setDrafts(saved ?? {}), [saved]);
  const textOf = (
    prompts: BossSettings["prompts"],
    key: ProjectBossPromptKey,
  ) => prompts?.[key] ?? DEFAULT_PROJECT_BOSS_PROMPTS[key];
  const dirty = PROJECT_BOSS_PROMPT_KEYS.some(
    (key) => textOf(drafts, key) !== textOf(saved, key),
  );
  return (
    <SettingsItem
      shared
      as="form"
      label={t("projectBossPromptsTitle")}
      description={t("projectBossPromptsDescription")}
      layout="custom"
      className={styles.stacked}
      containerProps={{
        onSubmit: (event) => {
          event.preventDefault();
          if (!dirty || saving) return;
          setSaving(true);
          void onSave(drafts).finally(() => setSaving(false));
        },
      }}
    >
      <div className={rowsStyles.itemInfo} data-settings-info>
        <strong>{t("projectBossPromptsTitle")}</strong>
        <p>{t("projectBossPromptsDescription")}</p>
      </div>
      {PROJECT_BOSS_PROMPT_KEYS.map((key) => {
        const text = textOf(drafts, key);
        return (
          <div key={key} className={styles.prompt}>
            <Field label={t(PROMPT_LABELS[key])}>
              <Textarea
                mono
                rows={key === "start" ? 12 : 3}
                maxLength={MAX_PROJECT_BOSS_PROMPT_LENGTH}
                value={text}
                onChange={({ target }) =>
                  setDrafts((current) => ({ ...current, [key]: target.value }))
                }
              />
            </Field>
            {text !== DEFAULT_PROJECT_BOSS_PROMPTS[key] && (
              <Button
                variant="ghost"
                size="small"
                className={styles.reset}
                onClick={() => setDrafts(({ [key]: _reset, ...rest }) => rest)}
              >
                {t("projectBossPromptReset")}
              </Button>
            )}
          </div>
        );
      })}
      <Button
        variant="primary"
        type="submit"
        className={styles.save}
        disabled={!dirty || saving}
      >
        {t(saving ? "providersSaving" : "providersSave")}
      </Button>
    </SettingsItem>
  );
}
