import type {
  ModelInfo,
  ProviderInfo,
  ProviderName,
} from "@yep-anywhere/shared";
import { type RefObject, useCallback, useEffect, useMemo } from "react";
import type { useI18n } from "../i18n";
import {
  getEffortLevelOptions,
  getNextToggledThinkingMode,
  getThinkingModeOptions,
  resolveSupportedEffortLevel,
  resolveSupportedThinkingMode,
} from "../lib/effortLevels";
import { normalizeProviderKey } from "../lib/modelIndicatorText";
import type { EffortLevel, ThinkingMode } from "./useModelSettings";

type ToolbarTranslate = ReturnType<typeof useI18n>["t"];

/** The thinking choices the session's provider and model support. */
export function useToolbarThinkingOptions({
  t,
  providers,
  thinkingProvider,
  thinkingModel,
  selectedThinkingMode,
  selectedThinkingLevel,
}: {
  t: ToolbarTranslate;
  providers: ProviderInfo[];
  thinkingProvider: string | undefined;
  thinkingModel: string | undefined;
  selectedThinkingMode: ThinkingMode;
  selectedThinkingLevel: EffortLevel;
}) {
  const normalizedThinkingProvider = useMemo(
    () => normalizeProviderKey(thinkingProvider),
    [thinkingProvider],
  );
  const thinkingProviderInfo = useMemo(
    () =>
      providers.find(
        (provider) => provider.name === normalizedThinkingProvider,
      ) ?? null,
    [normalizedThinkingProvider, providers],
  );
  const thinkingModelInfo = useMemo<ModelInfo | null>(
    () =>
      thinkingProviderInfo?.models?.find(
        (model) => model.id === thinkingModel,
      ) ?? null,
    [thinkingModel, thinkingProviderInfo],
  );
  const thinkingEffortOptions = useMemo(
    () =>
      getEffortLevelOptions({
        provider:
          thinkingProviderInfo ?? (normalizedThinkingProvider as ProviderName),
        model: thinkingModelInfo ?? thinkingModel,
        translate: t,
      }),
    [
      thinkingModel,
      thinkingModelInfo,
      thinkingProviderInfo,
      normalizedThinkingProvider,
      t,
    ],
  );
  const effectiveThinkingLevel = useMemo(
    () =>
      resolveSupportedEffortLevel(selectedThinkingLevel, thinkingEffortOptions),
    [selectedThinkingLevel, thinkingEffortOptions],
  );
  const thinkingModeOptions = useMemo(
    () =>
      getThinkingModeOptions({
        provider:
          thinkingProviderInfo ?? (normalizedThinkingProvider as ProviderName),
        model: thinkingModelInfo ?? thinkingModel,
        effortOptions: thinkingEffortOptions,
      }),
    [
      thinkingEffortOptions,
      thinkingModel,
      thinkingModelInfo,
      thinkingProviderInfo,
      normalizedThinkingProvider,
    ],
  );
  const effectiveThinkingMode = useMemo(
    () =>
      resolveSupportedThinkingMode(selectedThinkingMode, thinkingModeOptions),
    [selectedThinkingMode, thinkingModeOptions],
  );

  return {
    normalizedThinkingProvider,
    thinkingProviderInfo,
    thinkingModelInfo,
    thinkingEffortOptions,
    effectiveThinkingLevel,
    thinkingModeOptions,
    effectiveThinkingMode,
  };
}

/** Writes to the live process when it owns the selection, else the default. */
export function useToolbarThinkingActions({
  lastNonOffThinkingModeRef,
  effectiveThinkingMode,
  thinkingModeOptions,
  liveThinkingSelection,
  setSelectedThinkingMode,
  setSelectedEffortLevel,
}: {
  lastNonOffThinkingModeRef: RefObject<Exclude<ThinkingMode, "off">>;
  effectiveThinkingMode: ThinkingMode;
  thinkingModeOptions: readonly ThinkingMode[];
  liveThinkingSelection:
    | { onSetEffort: (level: EffortLevel) => void }
    | undefined;
  setSelectedThinkingMode: (mode: ThinkingMode) => void;
  setSelectedEffortLevel: (level: EffortLevel) => void;
}) {
  useEffect(() => {
    if (effectiveThinkingMode !== "off") {
      lastNonOffThinkingModeRef.current = effectiveThinkingMode;
    }
  }, [effectiveThinkingMode, lastNonOffThinkingModeRef]);

  const toggleThinkingEnabled = useCallback(() => {
    setSelectedThinkingMode(
      getNextToggledThinkingMode(
        effectiveThinkingMode,
        lastNonOffThinkingModeRef.current,
        thinkingModeOptions,
      ),
    );
  }, [
    effectiveThinkingMode,
    lastNonOffThinkingModeRef,
    setSelectedThinkingMode,
    thinkingModeOptions,
  ]);
  const setSelectedThinkingEffortMode = useCallback(
    (level: EffortLevel) => {
      if (liveThinkingSelection) {
        liveThinkingSelection.onSetEffort(level);
        return;
      }
      setSelectedEffortLevel(level);
      setSelectedThinkingMode("on");
    },
    [liveThinkingSelection, setSelectedEffortLevel, setSelectedThinkingMode],
  );

  return { toggleThinkingEnabled, setSelectedThinkingEffortMode };
}
