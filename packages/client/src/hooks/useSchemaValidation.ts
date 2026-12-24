import { useCallback, useState } from "react";
import { UI_KEYS } from "../lib/storageKeys";

export interface SchemaValidationSettings {
  enabled: boolean;
  ignoredTools: string[];
}
const DEFAULT_SETTINGS: SchemaValidationSettings = {
  enabled: false,
  ignoredTools: [],
};

function loadSettings(): SchemaValidationSettings {
  const stored = localStorage.getItem(UI_KEYS.schemaValidation);
  if (!stored) return DEFAULT_SETTINGS;
  try {
    return { ...DEFAULT_SETTINGS, ...JSON.parse(stored) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function saveSettings(settings: SchemaValidationSettings) {
  localStorage.setItem(UI_KEYS.schemaValidation, JSON.stringify(settings));
}

/**
 * Hook to manage schema validation settings.
 * When enabled, tool results are validated against Zod schemas.
 * Validation failures are logged to console.
 */
export function useSchemaValidation() {
  const [settings, setSettingsState] =
    useState<SchemaValidationSettings>(loadSettings);

  const setEnabled = useCallback((enabled: boolean) => {
    setSettingsState((prev) => {
      const newSettings = { ...prev, enabled };
      saveSettings(newSettings);
      return newSettings;
    });
  }, []);

  const setIgnoredTools = useCallback((ignoredTools: string[]) => {
    setSettingsState((prev) => {
      const newSettings = { ...prev, ignoredTools };
      saveSettings(newSettings);
      return newSettings;
    });
  }, []);

  return { settings, setEnabled, setIgnoredTools };
}
