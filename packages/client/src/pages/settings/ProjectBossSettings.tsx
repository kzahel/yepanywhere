import {
  DEFAULT_PROJECT_BOSS_ASK_MINUTES,
  DEFAULT_PROJECT_BOSS_MESSAGE_PREFIX,
  DEFAULT_PROJECT_BOSS_NEWS_MINUTES,
  DEFAULT_PROJECT_BOSS_PROMPTS,
  MAX_PROJECT_BOSS_MESSAGE_PREFIX_LENGTH,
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
import { type ReactNode, useId, useState } from "react";
import { Banner } from "../../components/ui/Banner";
import { Button } from "../../components/ui/Button";
import { CommittedRangeInput } from "../../components/ui/CommittedRangeInput";
import { Field, Select, Textarea, TextInput } from "../../components/ui/Field";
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

type PromptTexts = Partial<Record<ProjectBossPromptKey, string>>;

const PROMPT_LABELS = {
  start: "projectBossPromptStart",
  joined: "projectBossPromptJoined",
  left: "projectBossPromptLeft",
  news: "projectBossPromptNews",
  ended: "projectBossPromptEnded",
} as const satisfies Record<ProjectBossPromptKey, string>;

/** Minutes a slider stops at; null, its last stop, is never. */
const ASK_STOPS = [0, 1, 2, 5, 10, 15, 30, 60, 120, null];
const NEWS_STOPS = [0, 5, 10, 15, 30, 60, 120, 240, 480, null];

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
      await updateSettings({ projectBoss: changes });
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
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
              title={t("projectBossLaunchTitle")}
              description={t("projectBossLaunchDescription")}
              none={t("projectBossLaunchAsk")}
              launch={boss.launch}
              onChange={(launch) => void save({ launch })}
            />
            <LaunchChoices
              title={t("projectBossWorkersTitle")}
              description={t("projectBossWorkersDescription")}
              none={t("projectBossLaunchUsual")}
              launch={boss.workers}
              // Refused by the API, which is how a boss starts sessions.
              omitMode={(provider, mode) =>
                provider === "antigravity" && mode === "plan"
              }
              onChange={(workers) => void save({ workers })}
            />
            <SettingsItem
              shared
              label={t("projectBossWaitTitle")}
              description={t("projectBossWaitDescription")}
              layout="custom"
              className={styles.stacked}
            >
              <div className={rowsStyles.itemInfo} data-settings-info>
                <strong>{t("projectBossWaitTitle")}</strong>
                <p>{t("projectBossWaitDescription")}</p>
              </div>
              <WaitSlider
                label={t("projectBossWaitAsks")}
                stops={ASK_STOPS}
                saved={
                  boss.askAfterMinutes === undefined
                    ? DEFAULT_PROJECT_BOSS_ASK_MINUTES
                    : boss.askAfterMinutes
                }
                onSave={(askAfterMinutes) => save({ askAfterMinutes })}
              />
              <WaitSlider
                label={t("projectBossWaitNews")}
                stops={NEWS_STOPS}
                saved={
                  boss.newsAfterMinutes === undefined
                    ? DEFAULT_PROJECT_BOSS_NEWS_MINUTES
                    : boss.newsAfterMinutes
                }
                onSave={(newsAfterMinutes) => save({ newsAfterMinutes })}
              />
            </SettingsItem>
            <TextSetting
              title={t("projectBossPrefixTitle")}
              description={t("projectBossPrefixDescription")}
              saved={boss.messagePrefix ?? DEFAULT_PROJECT_BOSS_MESSAGE_PREFIX}
              onSave={(messagePrefix) => save({ messagePrefix })}
            >
              {(field) => (
                <TextInput
                  {...field}
                  maxLength={MAX_PROJECT_BOSS_MESSAGE_PREFIX_LENGTH}
                  placeholder={t("projectBossPrefixNone")}
                />
              )}
            </TextSetting>
            <TextSetting
              title={t("projectBossAdditionTitle")}
              description={t("projectBossAdditionDescription")}
              saved={boss.promptAddition ?? ""}
              onSave={(promptAddition) => save({ promptAddition })}
            >
              {(field) => (
                <Textarea
                  {...field}
                  rows={4}
                  maxLength={MAX_PROJECT_BOSS_PROMPT_LENGTH}
                />
              )}
            </TextSetting>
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

function WaitSlider({
  label,
  stops: usualStops,
  saved,
  onSave,
}: {
  label: string;
  stops: readonly (number | null)[];
  /** Minutes, or null for never. */
  saved: number | null;
  onSave: (minutes: number | null) => Promise<boolean>;
}) {
  const { t } = useI18n();
  const id = useId();
  // A wait saved through the API may lie between the stops.
  const stops = usualStops.includes(saved)
    ? usualStops
    : [...usualStops, saved].sort((a, b) => (a ?? Infinity) - (b ?? Infinity));
  const [dragged, setDragged] = useState<number>();
  const minutes = dragged === undefined ? saved : (stops[dragged] ?? null);
  const text =
    minutes === null
      ? t("projectBossWaitNever")
      : minutes === 0
        ? t("projectBossWaitNow")
        : minutes < 60 || minutes % 60
          ? t("projectBossWaitMinutes", { count: minutes })
          : t("projectBossWaitHours", { count: minutes / 60 });
  return (
    <div className={styles.wait}>
      <label htmlFor={id}>{label}</label>
      <CommittedRangeInput
        id={id}
        className={styles.slider}
        min={0}
        max={stops.length - 1}
        step={1}
        value={stops.indexOf(saved)}
        aria-valuetext={text}
        onDraftChange={(index) =>
          setDragged(stops[index] === saved ? undefined : index)
        }
        onCommit={(index) =>
          void onSave(stops[index] ?? null).then(() => setDragged(undefined))
        }
      />
      <output htmlFor={id}>{text}</output>
    </div>
  );
}

function LaunchChoices({
  title,
  description,
  none,
  launch,
  omitMode,
  onChange,
}: {
  title: string;
  description: string;
  /** What it means to choose no provider. */
  none: string;
  launch: NewSessionDefaults | undefined;
  omitMode?: (provider: ProviderName, mode: PermissionMode) => boolean;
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
      label={title}
      description={description}
      layout="custom"
      className={styles.stacked}
      containerProps={{ role: "group", "aria-label": title }}
    >
      <div className={rowsStyles.itemInfo} data-settings-info>
        <strong>{title}</strong>
        <p>{description}</p>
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
            <option value="">{none}</option>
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
                  {getPermissionModeOptions({ model: model ?? null })
                    .filter((mode) => !omitMode?.(launch.provider!, mode))
                    .map((mode) => (
                      <option key={mode} value={mode}>
                        {t(MODE_LABELS[mode])}
                      </option>
                    ))}
                </Select>
              </Field>
            )}
          </>
        )}
      </div>
    </SettingsItem>
  );
}

function TextSetting({
  title,
  description,
  saved,
  onSave,
  children,
}: {
  title: string;
  description: string;
  saved: string;
  onSave: (text: string) => Promise<boolean>;
  children: (field: {
    "aria-label": string;
    value: string;
    onChange: (event: { target: { value: string } }) => void;
  }) => ReactNode;
}) {
  const { t } = useI18n();
  // Absent until edited, so another client's save shows here.
  const [edit, setEdit] = useState<string>();
  const [saving, setSaving] = useState(false);
  const text = edit ?? saved;
  const dirty = text.trim() !== saved.trim();
  const save = async () => {
    setSaving(true);
    // What is typed during the save stays.
    if (await onSave(text))
      setEdit((current) => (current === text ? undefined : current));
    setSaving(false);
  };
  return (
    <SettingsItem
      shared
      as="form"
      label={title}
      description={description}
      layout="custom"
      className={styles.stacked}
      containerProps={{
        onSubmit: (event) => {
          event.preventDefault();
          if (dirty && !saving) void save();
        },
      }}
    >
      <div className={rowsStyles.itemInfo} data-settings-info>
        <strong>{title}</strong>
        <p>{description}</p>
      </div>
      {children({
        "aria-label": title,
        value: text,
        onChange: ({ target }) => setEdit(target.value),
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

function Prompts({
  saved,
  onSave,
}: {
  saved: BossSettings["prompts"];
  onSave: (prompts: BossSettings["prompts"]) => Promise<boolean>;
}) {
  const { t } = useI18n();
  // Only what differs from the saved text, so a save or another client's
  // change never replaces what is being typed.
  const [edits, setEdits] = useState<PromptTexts>({});
  const [saving, setSaving] = useState(false);
  const savedText = (key: ProjectBossPromptKey) =>
    saved?.[key] ?? DEFAULT_PROJECT_BOSS_PROMPTS[key];
  const textOf = (key: ProjectBossPromptKey) => edits[key] ?? savedText(key);
  const dirty = PROJECT_BOSS_PROMPT_KEYS.some(
    (key) => textOf(key) !== savedText(key),
  );
  const edit = (key: ProjectBossPromptKey, text: string) =>
    setEdits(({ [key]: _previous, ...rest }) =>
      // During a save, text typed back to the old value is still an edit.
      text === savedText(key) && !saving ? rest : { ...rest, [key]: text },
    );
  const save = async () => {
    setSaving(true);
    const sent = Object.fromEntries(
      PROJECT_BOSS_PROMPT_KEYS.map((key) => [key, textOf(key)]),
    ) as Record<ProjectBossPromptKey, string>;
    const accepted = await onSave(
      Object.fromEntries(
        PROJECT_BOSS_PROMPT_KEYS.filter(
          (key) => sent[key] !== DEFAULT_PROJECT_BOSS_PROMPTS[key],
        ).map((key) => [key, sent[key]]),
      ),
    );
    if (accepted)
      setEdits((current) =>
        Object.fromEntries(
          Object.entries(current).filter(
            ([key, text]) => text !== sent[key as ProjectBossPromptKey],
          ),
        ),
      );
    setSaving(false);
  };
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
          if (dirty && !saving) void save();
        },
      }}
    >
      <div className={rowsStyles.itemInfo} data-settings-info>
        <strong>{t("projectBossPromptsTitle")}</strong>
        <p>{t("projectBossPromptsDescription")}</p>
      </div>
      {PROJECT_BOSS_PROMPT_KEYS.map((key) => {
        const text = textOf(key);
        return (
          <div key={key} className={styles.prompt}>
            <Field label={t(PROMPT_LABELS[key])}>
              <Textarea
                mono
                rows={key === "start" ? 12 : 3}
                maxLength={MAX_PROJECT_BOSS_PROMPT_LENGTH}
                value={text}
                onChange={({ target }) => edit(key, target.value)}
              />
            </Field>
            {text !== DEFAULT_PROJECT_BOSS_PROMPTS[key] && (
              <Button
                variant="ghost"
                size="small"
                className={styles.reset}
                onClick={() => edit(key, DEFAULT_PROJECT_BOSS_PROMPTS[key])}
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
