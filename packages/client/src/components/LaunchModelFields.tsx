import type {
  NewSessionDefaults,
  ProviderName,
  ProviderSessionDefaults,
  ThinkingOption,
} from "@yep-anywhere/shared";
import { getAvailableProviders, useProviders } from "../hooks/useProviders";
import { useI18n } from "../i18n";
import {
  getEffortLevelOptions,
  getThinkingModeOptions,
} from "../lib/effortLevels";
import {
  parseThinkingOption,
  toThinkingOption,
} from "../lib/newSessionOptions";
import { Field, Select } from "./ui/Field";

/**
 * Provider, model and thinking for a later launch, each of the last two free
 * to follow the new-session defaults. The caller lays the fields out.
 */
export function LaunchModelFields({
  launch,
  none,
  onChange,
}: {
  launch: NewSessionDefaults | undefined;
  /** What it means to choose no provider; absent when one is required. */
  none?: string;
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
    <>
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
          {none !== undefined && <option value="">{none}</option>}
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
        </>
      )}
    </>
  );
}
