// @vitest-environment jsdom

import { afterEach, describe, expect, it } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  __resetDeveloperModeForTest,
  getRelayDebugEnabled,
  getTrimmedConversationLoadingEnabled,
  useDeveloperMode,
} from "../../hooks/useDeveloperMode";
import { BROWSER_SETTINGS_BACKUP_VERSION } from "@yep-anywhere/shared";
import {
  applyBrowserSettingsBackup,
  captureBrowserSettings,
} from "../browserSettingsBackup";
import { BROWSER_LOCAL_KEYS, UI_KEYS } from "../storageKeys";

describe("browser settings backup", () => {
  afterEach(() => localStorage.clear());

  it("captures portable preferences without identity, secrets, or drafts", () => {
    localStorage.setItem(UI_KEYS.theme, "verydark");
    localStorage.setItem(UI_KEYS.sidebarMinimized, "true");
    localStorage.setItem(UI_KEYS.sidebarSpacing, "compact");
    localStorage.setItem(UI_KEYS.sidebarNestCreatedSessionsEnabled, "true");
    localStorage.setItem(UI_KEYS.userTurnFontSizeOffset, "2.5");
    localStorage.setItem(UI_KEYS.sourceControlCleanLanding, "latest-commit");
    localStorage.setItem(UI_KEYS.tooltipMode, "native");
    localStorage.setItem(UI_KEYS.tooltipDelayMs, "80");
    localStorage.setItem(UI_KEYS.conversationViewTurnLimit, "150");
    localStorage.setItem(UI_KEYS.widerConversationActivityPreviews, "true");
    localStorage.setItem(UI_KEYS.compactMultiImageGalleries, "false");
    localStorage.setItem(UI_KEYS.projectCodeNamesEnabled, "true");
    localStorage.setItem(UI_KEYS.projectCodeNameActivityPulseEnabled, "true");
    localStorage.setItem(UI_KEYS.speechMessagePrefixMode, "custom");
    localStorage.setItem(UI_KEYS.speechMessageCustomPrefix, "Dictated:");
    localStorage.setItem(UI_KEYS.speechUnspokenPunctuation, "true");
    localStorage.setItem(UI_KEYS.waveformButtonBackgroundOpacityPercent, "70");
    localStorage.setItem(UI_KEYS.keepMobileKeyboardOpenAfterDelivery, "true");
    localStorage.setItem(UI_KEYS.sessionReverseSearchMaxPagesPerAttempt, "25");
    localStorage.setItem(BROWSER_LOCAL_KEYS.model, "gpt-5.6");
    localStorage.setItem(BROWSER_LOCAL_KEYS.browserProfileId, "device-1");
    localStorage.setItem(BROWSER_LOCAL_KEYS.xaiSttApiKey, "secret");
    localStorage.setItem("draft-message-session-1", "unfinished");

    expect(captureBrowserSettings()).toEqual({
      [UI_KEYS.theme]: "verydark",
      [UI_KEYS.sidebarMinimized]: "true",
      [UI_KEYS.sidebarSpacing]: "compact",
      [UI_KEYS.sidebarNestCreatedSessionsEnabled]: "true",
      [UI_KEYS.userTurnFontSizeOffset]: "2.5",
      [UI_KEYS.sourceControlCleanLanding]: "latest-commit",
      [UI_KEYS.tooltipMode]: "native",
      [UI_KEYS.tooltipDelayMs]: "80",
      [UI_KEYS.conversationViewTurnLimit]: "150",
      [UI_KEYS.widerConversationActivityPreviews]: "true",
      [UI_KEYS.compactMultiImageGalleries]: "false",
      [UI_KEYS.projectCodeNamesEnabled]: "true",
      [UI_KEYS.projectCodeNameActivityPulseEnabled]: "true",
      [UI_KEYS.speechMessagePrefixMode]: "custom",
      [UI_KEYS.speechMessageCustomPrefix]: "Dictated:",
      [UI_KEYS.speechUnspokenPunctuation]: "true",
      [UI_KEYS.waveformButtonBackgroundOpacityPercent]: "70",
      [UI_KEYS.keepMobileKeyboardOpenAfterDelivery]: "true",
      [UI_KEYS.sessionReverseSearchMaxPagesPerAttempt]: "25",
      [BROWSER_LOCAL_KEYS.model]: "gpt-5.6",
    });
  });

  it("never carries the trimmed loading experiment to another browser", () => {
    const restore = (values: Record<string, string>) => {
      applyBrowserSettingsBackup({
        version: BROWSER_SETTINGS_BACKUP_VERSION,
        savedAt: "2026-12-23T12:00:00.000Z",
        values,
      });
      act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: null }));
      });
    };
    const { result } = renderHook(() => useDeveloperMode());
    act(() => result.current.setTrimmedConversationLoadingEnabled(true));
    act(() => result.current.setRelayDebugEnabled(true));
    const backup = captureBrowserSettings();
    // Backups made while the experiment was stored with the other settings.
    const older = {
      ...backup,
      [UI_KEYS.developerMode]: JSON.stringify({
        relayDebugEnabled: true,
        trimmedConversationLoadingEnabled: true,
      }),
      [UI_KEYS.trimmedConversationLoading]: "true",
    };

    for (const values of [backup, older]) {
      act(__resetDeveloperModeForTest);
      localStorage.clear();
      restore(values);
      expect(getRelayDebugEnabled()).toBe(true);
      expect(getTrimmedConversationLoadingEnabled()).toBe(false);
    }

    // Nor does another browser's backup end it where it was chosen.
    act(() => result.current.setTrimmedConversationLoadingEnabled(true));
    restore({ [UI_KEYS.theme]: "verydark" });
    expect(getTrimmedConversationLoadingEnabled()).toBe(true);
    act(__resetDeveloperModeForTest);
  });

  it("replaces the portable set while leaving unrelated storage intact", () => {
    localStorage.setItem(UI_KEYS.theme, "light");
    localStorage.setItem(UI_KEYS.fontSize, "large");
    localStorage.setItem(BROWSER_LOCAL_KEYS.browserProfileId, "device-1");

    applyBrowserSettingsBackup({
      version: BROWSER_SETTINGS_BACKUP_VERSION,
      savedAt: "2026-07-19T12:00:00.000Z",
      values: { [UI_KEYS.theme]: "verydark" },
    });

    expect(localStorage.getItem(UI_KEYS.theme)).toBe("verydark");
    expect(localStorage.getItem(UI_KEYS.fontSize)).toBeNull();
    expect(localStorage.getItem(BROWSER_LOCAL_KEYS.browserProfileId)).toBe(
      "device-1",
    );
  });
});
