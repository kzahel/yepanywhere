import { useCallback, useSyncExternalStore } from "react";
import { forgetRetainedResumes } from "../lib/rejectedResumeStorage";
import { UI_KEYS } from "../lib/storageKeys";

interface DeveloperModeSettings {
  /** Log relay requests/responses to console for debugging */
  relayDebugEnabled: boolean;
  /** Capture connection logs and send to server for debugging */
  remoteLogCollectionEnabled: boolean;
  /** Show connection status bars (green/orange/red) */
  showConnectionBars: boolean;
  retainRejectedSrpSessions: boolean;
  /**
   * Load session detail without the bodies Conversation View hides. Stored
   * under its own key: a settings backup restored in another browser must not
   * turn the experiment on there.
   */
  trimmedConversationLoadingEnabled: boolean;
}

const DEFAULT_SETTINGS: DeveloperModeSettings = {
  relayDebugEnabled: false,
  remoteLogCollectionEnabled: false,
  showConnectionBars: false,
  retainRejectedSrpSessions: false,
  trimmedConversationLoadingEnabled: false,
};

function getBrowserLocalStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function normalizeSettings(raw: unknown): DeveloperModeSettings {
  if (!raw || typeof raw !== "object") {
    return DEFAULT_SETTINGS;
  }
  const parsed = raw as Partial<DeveloperModeSettings>;
  return {
    retainRejectedSrpSessions: parsed.retainRejectedSrpSessions === true,
    trimmedConversationLoadingEnabled: false,
    relayDebugEnabled:
      parsed.relayDebugEnabled ?? DEFAULT_SETTINGS.relayDebugEnabled,
    remoteLogCollectionEnabled:
      parsed.remoteLogCollectionEnabled ??
      DEFAULT_SETTINGS.remoteLogCollectionEnabled,
    showConnectionBars:
      parsed.showConnectionBars ?? DEFAULT_SETTINGS.showConnectionBars,
  };
}

function loadSettings(): DeveloperModeSettings {
  const storage = getBrowserLocalStorage();
  if (!storage || typeof storage.getItem !== "function")
    return DEFAULT_SETTINGS;
  const settings = loadPortableSettings(storage);
  return storage.getItem(UI_KEYS.trimmedConversationLoading) === "true"
    ? { ...settings, trimmedConversationLoadingEnabled: true }
    : settings;
}

function loadPortableSettings(storage: Storage): DeveloperModeSettings {
  const stored = storage.getItem(UI_KEYS.developerMode);
  if (!stored) return DEFAULT_SETTINGS;
  try {
    return normalizeSettings(JSON.parse(stored));
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function saveSettings(settings: DeveloperModeSettings) {
  const storage = getBrowserLocalStorage();
  if (!storage || typeof storage.setItem !== "function") return;
  storage.setItem(
    UI_KEYS.developerMode,
    JSON.stringify({
      ...settings,
      trimmedConversationLoadingEnabled: undefined,
    }),
  );
}

// Simple external store for cross-component sync
let currentSettings = loadSettings();
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getSnapshot() {
  return currentSettings;
}

function updateSettings(newSettings: DeveloperModeSettings) {
  if (
    !newSettings.retainRejectedSrpSessions &&
    currentSettings.retainRejectedSrpSessions
  )
    forgetRetainedResumes();
  currentSettings = newSettings;
  saveSettings(newSettings);
  for (const listener of listeners) {
    listener();
  }
}

// A stale tab must not re-enable retention when changing an unrelated setting.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (
      event.key !== UI_KEYS.developerMode &&
      event.key !== UI_KEYS.trimmedConversationLoading &&
      event.key !== null
    )
      return;
    currentSettings = loadSettings();
    for (const listener of listeners) listener();
  });
}

export function setRemoteLogCollectionEnabledValue(enabled: boolean): void {
  updateSettings({ ...currentSettings, remoteLogCollectionEnabled: enabled });
}

export function __resetDeveloperModeForTest(): void {
  currentSettings = DEFAULT_SETTINGS;
  const storage = getBrowserLocalStorage();
  if (storage && typeof storage.removeItem === "function") {
    storage.removeItem(UI_KEYS.developerMode);
    storage.removeItem(UI_KEYS.trimmedConversationLoading);
  }
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Hook to manage developer mode settings.
 * Settings are persisted to localStorage and synced across components.
 */
export function useDeveloperMode() {
  const settings = useSyncExternalStore(subscribe, getSnapshot);

  const setRelayDebugEnabled = useCallback((enabled: boolean) => {
    updateSettings({ ...currentSettings, relayDebugEnabled: enabled });
  }, []);

  const setRemoteLogCollectionEnabled = useCallback(
    setRemoteLogCollectionEnabledValue,
    [],
  );

  const setShowConnectionBars = useCallback((enabled: boolean) => {
    updateSettings({ ...currentSettings, showConnectionBars: enabled });
  }, []);

  const setRetainRejectedSrpSessions = useCallback((enabled: boolean) => {
    updateSettings({
      ...currentSettings,
      retainRejectedSrpSessions: enabled,
    });
  }, []);

  const setTrimmedConversationLoadingEnabled = useCallback(
    (enabled: boolean) => {
      getBrowserLocalStorage()?.setItem(
        UI_KEYS.trimmedConversationLoading,
        String(enabled),
      );
      updateSettings({
        ...currentSettings,
        trimmedConversationLoadingEnabled: enabled,
      });
    },
    [],
  );

  return {
    trimmedConversationLoadingEnabled:
      settings.trimmedConversationLoadingEnabled,
    setTrimmedConversationLoadingEnabled,
    relayDebugEnabled: settings.relayDebugEnabled,
    setRelayDebugEnabled,
    remoteLogCollectionEnabled: settings.remoteLogCollectionEnabled,
    setRemoteLogCollectionEnabled,
    retainRejectedSrpSessions: settings.retainRejectedSrpSessions,
    setRetainRejectedSrpSessions,
    showConnectionBars: settings.showConnectionBars,
    setShowConnectionBars,
  };
}

/**
 * Get the current relay debug setting without React hooks.
 * Used by SecureConnection to check the setting synchronously.
 */
export function getRelayDebugEnabled(): boolean {
  return currentSettings.relayDebugEnabled;
}

/**
 * Get the current remote log collection setting without React hooks.
 * Used by ClientLogCollector to check the setting synchronously.
 */
export function getRemoteLogCollectionEnabled(): boolean {
  return currentSettings.remoteLogCollectionEnabled;
}

/** Read at request time by the session-detail loading layer. */
export function getTrimmedConversationLoadingEnabled(): boolean {
  return currentSettings.trimmedConversationLoadingEnabled;
}

/**
 * Subscribe to developer mode setting changes (non-React).
 * Returns an unsubscribe function.
 */
export function subscribeDeveloperMode(listener: () => void): () => void {
  return subscribe(listener);
}
