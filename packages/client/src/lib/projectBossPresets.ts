import type {
  NewSessionDefaults,
  ProjectBossPreset,
  ProviderInfo,
} from "@yep-anywhere/shared";
import { canonicalThinkingOption, displayModelId } from "@yep-anywhere/shared";
import type { TranslationFn } from "../i18n";
import { getEffortLevelLabel } from "./effortLevels";
import { createLocalStorageValue } from "./localStorageValue";
import { parseThinkingOption, toThinkingOption } from "./newSessionOptions";
import { UI_KEYS } from "./storageKeys";

/** The preset this browser last started a session with, by its key. */
export const lastBossPreset = createLocalStorageValue<string>(
  UI_KEYS.projectBossLastPreset,
  "",
  (raw) => raw,
);

export const presetKey = ({ provider, model, thinking }: ProjectBossPreset) =>
  JSON.stringify([
    provider,
    model ?? "",
    thinking ? canonicalThinkingOption(thinking) : "",
  ]);

export function launchFromPreset({
  provider,
  model,
  thinking,
}: ProjectBossPreset): NewSessionDefaults {
  const chosen = thinking ? parseThinkingOption(thinking) : undefined;
  return {
    provider,
    providers: {
      [provider]: {
        ...(model ? { model } : {}),
        ...(chosen ? { thinkingMode: chosen.mode } : {}),
        ...(chosen?.mode === "on" ? { effortLevel: chosen.effort } : {}),
      },
    },
  };
}

export function presetFromLaunch(
  launch: NewSessionDefaults | undefined,
): ProjectBossPreset | undefined {
  if (!launch?.provider) return undefined;
  const own = launch.providers?.[launch.provider];
  return {
    provider: launch.provider,
    ...(own?.model ? { model: own.model } : {}),
    ...(own?.thinkingMode
      ? {
          thinking: toThinkingOption(
            own.thinkingMode,
            own.effortLevel ?? "high",
          ),
        }
      : {}),
  };
}

/** A preset has no name of its own: "Codex · gpt-6 · High". */
export function presetText(
  { provider, model, thinking }: ProjectBossPreset,
  providers: readonly ProviderInfo[],
  t: TranslationFn,
): string {
  const info = providers.find(({ name }) => name === provider);
  const chosen = thinking ? parseThinkingOption(thinking) : undefined;
  return [
    info?.displayName ?? provider,
    model &&
      (info?.models?.find(({ id }) => id === model)?.name ??
        displayModelId(model)),
    chosen &&
      (chosen.mode === "on"
        ? getEffortLevelLabel(chosen.effort, provider, t)
        : t(
            chosen.mode === "off"
              ? "modelSettingsThinkingOffLabel"
              : "modelSettingsThinkingAutoLabel",
          )),
  ]
    .filter(Boolean)
    .join(" · ");
}
