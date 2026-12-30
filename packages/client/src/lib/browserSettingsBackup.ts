import {
  BROWSER_SETTINGS_BACKUP_VERSION,
  type BrowserSettingsBackup,
  type BrowserSettingsBackupValues,
} from "@yep-anywhere/shared";
import { BROWSER_LOCAL_KEYS, UI_KEYS } from "./storageKeys";

export const TYPOGRAPHY_SETTINGS_KEYS = [
  UI_KEYS.fontSize,
  UI_KEYS.outputProseFont,
  UI_KEYS.outputProseWebFont,
  UI_KEYS.outputUiFont,
  UI_KEYS.outputUiWebFont,
  UI_KEYS.titleFont,
  UI_KEYS.titleWebFont,
  UI_KEYS.userTurnFontSizeOffset,
  UI_KEYS.tooltipFontSizeOffset,
  UI_KEYS.outputProseFontSize,
  UI_KEYS.outputFixedFont,
  UI_KEYS.outputFixedWebFont,
  UI_KEYS.outputFixedFontSizeOffset,
  UI_KEYS.outputProseThinkingFontSizeOffset,
  UI_KEYS.outputProseMathFontSizeOffset,
  UI_KEYS.outputProseLineSpacingPercent,
  UI_KEYS.outputProseVerticalSpacing,
  UI_KEYS.outputProseVerticalSpacingPercent,
] as const;

// Installation, host, hardware, bandwidth and local cache settings stay here.
export const NON_PORTABLE_BROWSER_SETTINGS_KEYS = [
  UI_KEYS.projectAppAutoReload,
  UI_KEYS.projectBossLastPreset,
  UI_KEYS.searchConcurrency,
  UI_KEYS.sessionActiveWindowTrim,
  UI_KEYS.sessionDomLinger,
  UI_KEYS.speechKeepMicWarm,
  UI_KEYS.autoRunLocalHtmlPreview,
  UI_KEYS.commitReadWatermarks,
  UI_KEYS.speechAudioWorklet,
  UI_KEYS.speechMicDeviceId,
  UI_KEYS.multiHostWorkspaceEnabled,
  UI_KEYS.multiHostWorkspaceHostIds,
  UI_KEYS.multiHostWorkspaceLastActiveHostId,
  UI_KEYS.sessionTranscriptCache,
  UI_KEYS.sessionTranscriptCacheBudgetMb,
  UI_KEYS.sessionTranscriptCacheTtlHours,
  UI_KEYS.sessionLastTranscriptBytes,
  UI_KEYS.emulatorMaxFps,
  UI_KEYS.emulatorMaxWidth,
  UI_KEYS.emulatorQuality,
  UI_KEYS.emulatorAdaptiveFps,
  UI_KEYS.attachmentUploadQuality,
  UI_KEYS.trimmedConversationLoading,
  BROWSER_LOCAL_KEYS.speechMethod,
  BROWSER_LOCAL_KEYS.grokSpeechAudio,
  BROWSER_LOCAL_KEYS.parakeetSpeechModel,
  BROWSER_LOCAL_KEYS.whisperSpeechModel,
  BROWSER_LOCAL_KEYS.xaiSttApiKey,
  BROWSER_LOCAL_KEYS.browserProfileId,
  BROWSER_LOCAL_KEYS.recentProject,
] as const;

export const BROWSER_SETTINGS_BACKUP_KEYS = [
  ...TYPOGRAPHY_SETTINGS_KEYS,
  UI_KEYS.attachmentAction,
  UI_KEYS.locale,
  UI_KEYS.theme,
  UI_KEYS.sidebarSpacing,
  UI_KEYS.panelSlideAnimations,
  UI_KEYS.diffViewMode,
  UI_KEYS.mediaGalleryViewMode,
  UI_KEYS.outputToolPreviewLineCount,
  UI_KEYS.tabSize,
  UI_KEYS.contentMaxWidth,
  UI_KEYS.projectAppComposing,
  UI_KEYS.sessionRightPane,
  UI_KEYS.sessionRightPaneWidth,
  UI_KEYS.pdfjsRenderer,
  UI_KEYS.duckDbPreview,
  UI_KEYS.unicodeProseMath,
  UI_KEYS.transcriptMarginNavigation,
  UI_KEYS.escapeInterruptDisabled,
  UI_KEYS.composerPromptRail,
  UI_KEYS.bossBannerHidden,
  UI_KEYS.sourceControlCleanLanding,
  UI_KEYS.sidebarWidth,
  UI_KEYS.sidebarExpanded,
  UI_KEYS.sidebarMinimized,
  UI_KEYS.sidebarSectionExpansion,
  UI_KEYS.sidebarDuplicateHidingEnabled,
  UI_KEYS.sidebarNestCreatedSessionsEnabled,
  UI_KEYS.startedSessionsRailEnabled,
  UI_KEYS.routerDashboardSidebarEnabled,
  UI_KEYS.funPhrases,
  UI_KEYS.streamingEnabled,
  UI_KEYS.liveToolOutputEnabled,
  UI_KEYS.speechReducePlayback,
  UI_KEYS.speechUnspokenPunctuation,
  UI_KEYS.speechFollowUpListenMs,
  UI_KEYS.speechAsrAttributionMs,
  UI_KEYS.speechMessagePrefixMode,
  UI_KEYS.speechMessageCustomPrefix,
  UI_KEYS.steersWhereReceived,
  UI_KEYS.keepMobileKeyboardOpenAfterDelivery,
  UI_KEYS.questionAsides,
  UI_KEYS.backgroundSessionCreation,
  UI_KEYS.questionReminderTurns,
  UI_KEYS.developerMode,
  UI_KEYS.multiHostWorkspaceRecentScope,
  UI_KEYS.conversationView,
  UI_KEYS.workflowTags,
  UI_KEYS.acliCommentary,
  UI_KEYS.conversationViewTurnLimit,
  UI_KEYS.widerConversationActivityPreviews,
  UI_KEYS.glossaryHints,
  UI_KEYS.sessionToolbarPresence,
  UI_KEYS.waveformButtonBackgroundOpacityPercent,
  UI_KEYS.sessionToolbarVisibility,
  UI_KEYS.sessionToolbarPriority,
  UI_KEYS.tooltipMode,
  UI_KEYS.tooltipDelayMs,
  UI_KEYS.sessionHoverCardShowDelayMs,
  UI_KEYS.sessionHoverCardMaxHeightPx,
  UI_KEYS.sessionGeneratedTitleEnabled,
  UI_KEYS.sessionGeneratedTitleLength,
  UI_KEYS.quoteReplyButtonMode,
  UI_KEYS.selectionQuoteActionEnabled,
  UI_KEYS.selectionTextCopyActionEnabled,
  UI_KEYS.selectionSourceCopyActionEnabled,
  UI_KEYS.selectionRichCopyActionEnabled,
  UI_KEYS.selectionNewSessionActionEnabled,
  UI_KEYS.sessionThinkingVisible,
  UI_KEYS.cacheMissEventOutcomeFilter,
  UI_KEYS.settingsSearchMatchValues,
  UI_KEYS.newSessionAdvancedOptionsExpanded,
  UI_KEYS.newProjectGitInit,
  UI_KEYS.sessionThinkingLatestOnly,
  UI_KEYS.sessionLoadingProgress,
  UI_KEYS.sessionInitialHistoryCompactions,
  UI_KEYS.sessionReverseSearchMaxPagesPerAttempt,
  UI_KEYS.sessionScrollBehavior,
  UI_KEYS.sessionDetailShadowDiagnostics,
  UI_KEYS.stableToolPreviewRendering,
  UI_KEYS.inlineMediaExpandedByDefault,
  UI_KEYS.compactMultiImageGalleries,
  UI_KEYS.recentProjectPathLinks,
  UI_KEYS.projectPathLinks,
  UI_KEYS.mentionedDirectoryLinks,
  UI_KEYS.schemaValidation,
  UI_KEYS.tabTitleActivityEnabled,
  UI_KEYS.composerBeaconEnabled,
  UI_KEYS.projectCodeNamesEnabled,
  UI_KEYS.projectCodeNameActivityPulseEnabled,
  UI_KEYS.settingsIconStyle,
  UI_KEYS.flatSettingsIcons,
  BROWSER_LOCAL_KEYS.model,
  BROWSER_LOCAL_KEYS.thinkingLevel,
  BROWSER_LOCAL_KEYS.thinkingEnabled,
  BROWSER_LOCAL_KEYS.thinkingMode,
  BROWSER_LOCAL_KEYS.showThinking,
  BROWSER_LOCAL_KEYS.voiceInputEnabled,
  BROWSER_LOCAL_KEYS.speechSmartTurn,
  BROWSER_LOCAL_KEYS.notifyInApp,
] as const;

export type PortableSettingKey = (typeof BROWSER_SETTINGS_BACKUP_KEYS)[number];
export type PortableSettings = Partial<
  Record<PortableSettingKey, string | null>
>;

export function captureBrowserSettings(
  storage: Pick<Storage, "getItem"> = window.localStorage,
  keys: readonly PortableSettingKey[] = BROWSER_SETTINGS_BACKUP_KEYS,
): BrowserSettingsBackupValues {
  const values: BrowserSettingsBackupValues = {};
  for (const key of keys) {
    const value = storage.getItem(key);
    if (value !== null) values[key] = value;
  }
  return values;
}

function restoreValues(
  values: PortableSettings,
  storage: Pick<Storage, "setItem" | "removeItem">,
  keys: readonly PortableSettingKey[],
): void {
  for (const key of keys) {
    const value = Object.hasOwn(values, key) ? values[key] : undefined;
    if (typeof value === "string") {
      storage.setItem(key, value);
    } else {
      storage.removeItem(key);
    }
  }
}

/** Replace the portable preference set, rolling back if localStorage rejects. */
export function applyBrowserSettingsBackup(
  backup: BrowserSettingsBackup,
  storage: Pick<
    Storage,
    "getItem" | "setItem" | "removeItem"
  > = window.localStorage,
): void {
  if (backup.version !== BROWSER_SETTINGS_BACKUP_VERSION) {
    throw new Error(`Unsupported browser settings version: ${backup.version}`);
  }
  applyBrowserSettingsValues(
    backup.values,
    BROWSER_SETTINGS_BACKUP_KEYS,
    storage,
  );
}

export function applyBrowserSettingsValues(
  values: PortableSettings,
  keys: readonly PortableSettingKey[],
  storage: Pick<
    Storage,
    "getItem" | "setItem" | "removeItem"
  > = window.localStorage,
): void {
  const previous = captureBrowserSettings(storage, keys);
  try {
    restoreValues(values, storage, keys);
  } catch (error) {
    restoreValues(previous, storage, keys);
    throw error;
  }
}
