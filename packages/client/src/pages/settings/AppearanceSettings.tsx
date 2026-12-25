import { undoEntry } from "./appearanceUndo";
import { getSettingsIconStyleLabel } from "./appearanceOptionLabels";
import { settingsIconStyleClasses } from "./SettingsCategoryIcons";
import rowsStyles from "./SettingsRows.module.css";
import iconsStyles from "./SettingsCategoryIcons.module.css";
import { SERVER_CAPABILITIES, serverHasCapability } from "@yep-anywhere/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Button, IconButton } from "../../components/ui/Button";
import { Select, TextInput } from "../../components/ui/Field";
import {
  DEFAULT_CONTENT_MAX_WIDTH_PX,
  MAX_CONTENT_MAX_WIDTH_PX,
  MIN_CONTENT_MAX_WIDTH_PX,
  useContentMaxWidth,
} from "../../hooks/useContentMaxWidth";
import {
  DEFAULT_HOVERCARD_MAX_HEIGHT_PX,
  HOVERCARD_MAX_HEIGHT_MAX_PX,
  HOVERCARD_MAX_HEIGHT_MIN_PX,
  HOVERCARD_MAX_HEIGHT_STEP_PX,
  useHoverCardAppearance,
} from "../../hooks/useHoverCardAppearance";
import { estimateHoverCardPromptLines } from "../../components/sessionHoverCardLines";
import { useProjectAppComposing } from "../../hooks/useProjectAppComposing";
import { useDeveloperMode } from "../../hooks/useDeveloperMode";
import { useFontSize } from "../../hooks/useFontSize";
import { useFunPhrases } from "../../hooks/useFunPhrases";
import {
  DEFAULT_GENERATED_TITLE_LENGTH,
  GENERATED_TITLE_LENGTH_MAX,
  GENERATED_TITLE_LENGTH_MIN,
  GENERATED_TITLE_LENGTH_STEP,
  useGeneratedTitleLength,
} from "../../hooks/useGeneratedTitleLength";
import { useGeneratedTitleEnabled } from "../../hooks/useGeneratedTitleEnabled";
import { useInlineMedia } from "../../hooks/useInlineMedia";
import {
  DEFAULT_OUTPUT_TOOL_PREVIEW_LINE_COUNT,
  OUTPUT_TOOL_PREVIEW_LINE_COUNT_MAX,
  OUTPUT_TOOL_PREVIEW_LINE_COUNT_MIN,
  OUTPUT_TOOL_PREVIEW_LINE_COUNT_STEP,
  useOutputAppearance,
} from "../../hooks/useOutputAppearance";
import { useQuoteReplyButtonMode } from "../../hooks/useQuoteReplyButtonMode";
import { SettingsItem } from "./SettingsItem";
import { useSettingsPaneTitle } from "./SettingsPaneTitleContext";
import { SettingsSection } from "./SettingsSection";
import { useSettingsUndoBaseline } from "./SettingsUndoContext";
import { useRemoteBasePath } from "../../hooks/useRemoteBasePath";
import {
  SETTINGS_ICON_STYLES,
  useSettingsIconStyle,
} from "../../hooks/useSettingsIconStyle";
import {
  SIDEBAR_SPACINGS,
  useSidebarSpacing,
} from "../../hooks/useSidebarSpacing";
import { TAB_SIZES, useTabSize } from "../../hooks/useTabSize";
import { useTabTitleActivityPreference } from "../../hooks/useTabTitleActivityPreference";
import { useComposerBeaconPreference } from "../../hooks/useComposerBeaconPreference";
import { THEMES, useTheme } from "../../hooks/useTheme";
import { SUPPORTED_LOCALES, useI18n } from "../../i18n";
import {
  getLocaleLabel,
  getSidebarSpacingLabel,
  getTabSizeLabel,
  getThemeLabel,
} from "../../i18n-settings";
import {
  settingsCategoryEmojiIcons,
  settingsCategoryIcons,
} from "./SettingsCategoryIcons";
import styles from "./AppearanceSettings.module.css";
import { CommittedRangeInput } from "../../components/ui/CommittedRangeInput";
import { CommittedRangeNumberInput } from "../../components/ui/CommittedRangeNumberInput";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import { Switch } from "../../components/ui/Switch";
import {
  DEFAULT_TOOLTIP_DELAY_MS,
  TOOLTIP_DELAY_MAX_MS,
  TOOLTIP_DELAY_MIN_MS,
  TOOLTIP_DELAY_STEP_MS,
  useTooltipAppearance,
} from "../../hooks/useTooltipAppearance";
import { useWiderConversationActivityPreviews } from "../../hooks/useWiderConversationActivityPreviews";
import { useWorkflowTags } from "../../hooks/useWorkflowTags";
import { FilePreviewSettings } from "./FilePreviewSettings";
import {
  SidebarListSettings,
  useSidebarListSettings,
} from "./SidebarListSettings";
import { duckDbPreview, useDuckDbPreview } from "../../lib/duckDbPreview";
import { useUnicodeProseMathSetting } from "../../hooks/useUnicodeProseMathSetting";
import { useTranscriptMarginNavigation } from "../../hooks/useTranscriptMarginNavigation";
import { useComposerPromptRail } from "../../hooks/useComposerPromptRail";
import { useSessionRightPaneSetting } from "../../hooks/useSessionRightPaneSetting";
import { usePanelSlideAnimations } from "../../hooks/usePanelSlideAnimations";
import { useAcliCommentarySetting } from "../../hooks/useAcliCommentarySetting";
import { useSelectionActionPreferences } from "../../hooks/useSelectionActionPreferences";
import { useGlossaryHints } from "../../hooks/useGlossaryHints";
import { useProjectCodeNamePreferences } from "../../hooks/useProjectCodeNamePreferences";
import {
  projectPathLinkStores,
  useGlobalProjectPathLinkSettings,
} from "../../lib/projectPathLinkPreferences";
import { useVersion } from "../../hooks/useVersion";
import { QuoteSelectionActionSettings } from "./QuoteSelectionActionSettings";
import { formatNumberSetting, TypographySettings } from "./TypographySettings";

export function AppearanceSettings() {
  const { locale, setLocale, t } = useI18n();
  useSettingsPaneTitle(t("appearanceSectionTitle"));
  const navigate = useNavigate();
  const basePath = useRemoteBasePath();
  const { fontSizePercent, setFontSizePercent } = useFontSize();
  const { sidebarSpacing, setSidebarSpacing } = useSidebarSpacing();
  const outputAppearance = useOutputAppearance();
  const {
    outputAppearanceSnapshot,
    outputFont,
    outputWebFont,
    outputUiFont,
    outputUiWebFont,
    titleFont,
    titleWebFont,
    userTurnFontSizeOffsetPx,
    tooltipFontSizeOffsetPx,
    outputFontSizePx,
    outputFixedFont,
    outputFixedWebFont,
    outputFixedFontSizeOffsetPx,
    outputThinkingFontSizeOffsetPx,
    outputMathFontSizeOffsetPx,
    outputLineSpacingPercent,
    outputVerticalSpacingPercent,
    outputToolPreviewLineCount,
    setOutputFont,
    setOutputWebFont,
    setOutputUiFont,
    setOutputUiWebFont,
    setTitleFont,
    setTitleWebFont,
    setUserTurnFontSizeOffsetPx,
    setTooltipFontSizeOffsetPx,
    setOutputFontSizePx,
    setOutputFixedFont,
    setOutputFixedWebFont,
    setOutputFixedFontSizeOffsetPx,
    setOutputThinkingFontSizeOffsetPx,
    setOutputMathFontSizeOffsetPx,
    setOutputLineSpacingPercent,
    setOutputVerticalSpacingPercent,
    setOutputToolPreviewLineCount,
  } = outputAppearance;

  const [typographyCheckpoint, setTypographyCheckpoint] = useState(() => ({
    fontSizePercent,
    output: outputAppearanceSnapshot,
  }));
  const { tabSize, setTabSize } = useTabSize();
  const { contentMaxWidth, setContentMaxWidth } = useContentMaxWidth();
  const {
    widerConversationActivityPreviews,
    setWiderConversationActivityPreviews,
  } = useWiderConversationActivityPreviews();
  const { glossaryHintsEnabled, setGlossaryHintsEnabled } = useGlossaryHints();
  const { workflowTagsEnabled, setWorkflowTagsEnabled } = useWorkflowTags();
  const { projectAppComposingEnabled, setProjectAppComposingEnabled } =
    useProjectAppComposing();
  const { sessionRightPaneEnabled, setSessionRightPaneEnabled } =
    useSessionRightPaneSetting();
  const duckDbEnabled = useDuckDbPreview();
  const {
    transcriptMarginNavigationEnabled,
    setTranscriptMarginNavigationEnabled,
  } = useTranscriptMarginNavigation();
  const { composerPromptRailEnabled, setComposerPromptRailEnabled } =
    useComposerPromptRail();
  const { panelSlideAnimations, setPanelSlideAnimations } =
    usePanelSlideAnimations();
  const { acliCommentaryEnabled, setAcliCommentaryEnabled } =
    useAcliCommentarySetting();
  const { version: versionInfo } = useVersion();

  const { unicodeProseMathEnabled, setUnicodeProseMathEnabled } =
    useUnicodeProseMathSetting();
  const unicodeProseMathSupported = serverHasCapability(
    versionInfo,
    SERVER_CAPABILITIES.unicodeProseMath.name,
  );
  const { hoverCardMaxHeightPx, setHoverCardMaxHeightPx } =
    useHoverCardAppearance();
  const { tooltipMode, tooltipDelayMs, setTooltipMode, setTooltipDelayMs } =
    useTooltipAppearance();
  const { generatedTitleLength, setGeneratedTitleLength } =
    useGeneratedTitleLength();
  const { generatedTitleEnabled, setGeneratedTitleEnabled } =
    useGeneratedTitleEnabled();
  // Estimated visible request lines at the chosen height. Uses the with-reply
  // case — the conservative estimate shown when a recent reply is also present.
  const hoverCardHeightLines = estimateHoverCardPromptLines(
    hoverCardMaxHeightPx,
    true,
  );
  const [contentMaxWidthDraft, setContentMaxWidthDraft] = useState(() =>
    String(contentMaxWidth),
  );
  const [hoverCardHeightDraft, setHoverCardHeightDraft] = useState(() =>
    String(hoverCardMaxHeightPx),
  );
  const [generatedTitleLengthDraft, setGeneratedTitleLengthDraft] = useState(
    () => String(generatedTitleLength),
  );
  const [outputFontSizeDraft, setOutputFontSizeDraft] = useState(() =>
    formatNumberSetting(outputFontSizePx),
  );
  const [outputFixedFontSizeOffsetDraft, setOutputFixedFontSizeOffsetDraft] =
    useState(() => formatNumberSetting(outputFixedFontSizeOffsetPx));
  const [
    outputThinkingFontSizeOffsetDraft,
    setOutputThinkingFontSizeOffsetDraft,
  ] = useState(() => formatNumberSetting(outputThinkingFontSizeOffsetPx));
  const [outputMathFontSizeOffsetDraft, setOutputMathFontSizeOffsetDraft] =
    useState(() => formatNumberSetting(outputMathFontSizeOffsetPx));
  const [outputLineSpacingDraft, setOutputLineSpacingDraft] = useState(() =>
    formatNumberSetting(outputLineSpacingPercent),
  );
  const [outputVerticalSpacingDraft, setOutputVerticalSpacingDraft] = useState(
    () => formatNumberSetting(outputVerticalSpacingPercent),
  );
  const [outputToolPreviewLineCountDraft, setOutputToolPreviewLineCountDraft] =
    useState(() => formatNumberSetting(outputToolPreviewLineCount));
  const { theme, setTheme } = useTheme();
  const { settingsIconStyle, setSettingsIconStyle } = useSettingsIconStyle();
  const {
    compactMultiImageGalleries,
    inlineMediaExpandedByDefault,
    setCompactMultiImageGalleries,
    setInlineMediaExpandedByDefault,
  } = useInlineMedia();
  const {
    projectPaths,
    recentBasenames: recentProjectPathLinksEnabled,
    mentionedDirectories,
  } = useGlobalProjectPathLinkSettings();
  const setRecentProjectPathLinksEnabled =
    projectPathLinkStores.recentBasenames.set;
  const quoteReplyButtonSettings = useQuoteReplyButtonMode();
  const { quoteReplyButtonMode, setQuoteReplyButtonMode } =
    quoteReplyButtonSettings;
  const selectionActionPreferences = useSelectionActionPreferences();
  const {
    selectionQuoteActionEnabled,
    setSelectionQuoteActionEnabled,
    selectionTextCopyActionEnabled,
    setSelectionTextCopyActionEnabled,
    selectionSourceCopyActionEnabled,
    setSelectionSourceCopyActionEnabled,
    selectionRichCopyActionEnabled,
    setSelectionRichCopyActionEnabled,
    selectionNewSessionActionEnabled,
    setSelectionNewSessionActionEnabled,
  } = selectionActionPreferences;
  const { funPhrasesEnabled, setFunPhrasesEnabled } = useFunPhrases();
  const sidebarListSettings = useSidebarListSettings();
  const {
    projectCodeNamesEnabled,
    setProjectCodeNamesEnabled,
    projectCodeNameActivityPulseEnabled,
    setProjectCodeNameActivityPulseEnabled,
  } = useProjectCodeNamePreferences();
  const { tabTitleActivityEnabled, setTabTitleActivityEnabled } =
    useTabTitleActivityPreference();
  const { composerBeaconEnabled, setComposerBeaconEnabled } =
    useComposerBeaconPreference();
  const { showConnectionBars, setShowConnectionBars } = useDeveloperMode();
  // Header undo: snapshot every appearance value at pane open; restore sets
  // each preference and re-syncs its draft field where one exists. Each row
  // pairs a value with its setter so the snapshot, change detection, and
  // restore cannot drift apart; a new setting is one row here.
  const undoEntries = [
    undoEntry(locale, setLocale),
    undoEntry(fontSizePercent, setFontSizePercent),
    undoEntry(sidebarSpacing, setSidebarSpacing),
    undoEntry(outputFont, setOutputFont),
    undoEntry(outputWebFont, setOutputWebFont),
    undoEntry(outputUiFont, setOutputUiFont),
    undoEntry(outputUiWebFont, setOutputUiWebFont),
    undoEntry(titleFont, setTitleFont),
    undoEntry(titleWebFont, setTitleWebFont),
    undoEntry(userTurnFontSizeOffsetPx, setUserTurnFontSizeOffsetPx),
    undoEntry(tooltipFontSizeOffsetPx, setTooltipFontSizeOffsetPx),
    undoEntry(outputFontSizePx, setOutputFontSizePx, (value) =>
      setOutputFontSizeDraft(formatNumberSetting(value)),
    ),
    undoEntry(outputFixedFont, setOutputFixedFont),
    undoEntry(outputFixedWebFont, setOutputFixedWebFont),
    undoEntry(
      outputFixedFontSizeOffsetPx,
      setOutputFixedFontSizeOffsetPx,
      (value) => setOutputFixedFontSizeOffsetDraft(formatNumberSetting(value)),
    ),
    undoEntry(
      outputThinkingFontSizeOffsetPx,
      setOutputThinkingFontSizeOffsetPx,
      (value) =>
        setOutputThinkingFontSizeOffsetDraft(formatNumberSetting(value)),
    ),
    undoEntry(
      outputMathFontSizeOffsetPx,
      setOutputMathFontSizeOffsetPx,
      (value) => setOutputMathFontSizeOffsetDraft(formatNumberSetting(value)),
    ),
    undoEntry(outputLineSpacingPercent, setOutputLineSpacingPercent, (value) =>
      setOutputLineSpacingDraft(formatNumberSetting(value)),
    ),
    undoEntry(
      outputVerticalSpacingPercent,
      setOutputVerticalSpacingPercent,
      (value) => setOutputVerticalSpacingDraft(formatNumberSetting(value)),
    ),
    undoEntry(
      outputToolPreviewLineCount,
      setOutputToolPreviewLineCount,
      (value) => setOutputToolPreviewLineCountDraft(formatNumberSetting(value)),
    ),
    undoEntry(tabSize, setTabSize),
    undoEntry(contentMaxWidth, setContentMaxWidth, (value) =>
      setContentMaxWidthDraft(String(value)),
    ),
    undoEntry(
      widerConversationActivityPreviews,
      setWiderConversationActivityPreviews,
    ),
    undoEntry(glossaryHintsEnabled, setGlossaryHintsEnabled),
    undoEntry(workflowTagsEnabled, setWorkflowTagsEnabled),
    undoEntry(sessionRightPaneEnabled, setSessionRightPaneEnabled),
    undoEntry(duckDbEnabled, duckDbPreview.set),
    undoEntry(projectAppComposingEnabled, setProjectAppComposingEnabled),
    undoEntry(
      transcriptMarginNavigationEnabled,
      setTranscriptMarginNavigationEnabled,
    ),
    undoEntry(composerPromptRailEnabled, setComposerPromptRailEnabled),
    undoEntry(panelSlideAnimations, setPanelSlideAnimations),
    undoEntry(acliCommentaryEnabled, setAcliCommentaryEnabled),
    undoEntry(tooltipDelayMs, setTooltipDelayMs),
    undoEntry(tooltipMode, setTooltipMode),
    undoEntry(hoverCardMaxHeightPx, setHoverCardMaxHeightPx, (value) =>
      setHoverCardHeightDraft(String(value)),
    ),
    undoEntry(generatedTitleEnabled, setGeneratedTitleEnabled),
    undoEntry(generatedTitleLength, setGeneratedTitleLength, (value) =>
      setGeneratedTitleLengthDraft(String(value)),
    ),
    undoEntry(theme, setTheme),
    undoEntry(settingsIconStyle, setSettingsIconStyle),
    undoEntry(inlineMediaExpandedByDefault, setInlineMediaExpandedByDefault),
    undoEntry(compactMultiImageGalleries, setCompactMultiImageGalleries),
    undoEntry(recentProjectPathLinksEnabled, setRecentProjectPathLinksEnabled),
    undoEntry(projectPaths, projectPathLinkStores.projectPaths.set),
    undoEntry(
      mentionedDirectories,
      projectPathLinkStores.mentionedDirectories.set,
    ),
    undoEntry(quoteReplyButtonMode, setQuoteReplyButtonMode),
    undoEntry(selectionQuoteActionEnabled, setSelectionQuoteActionEnabled),
    undoEntry(
      selectionTextCopyActionEnabled,
      setSelectionTextCopyActionEnabled,
    ),
    undoEntry(
      selectionSourceCopyActionEnabled,
      setSelectionSourceCopyActionEnabled,
    ),
    undoEntry(
      selectionRichCopyActionEnabled,
      setSelectionRichCopyActionEnabled,
    ),
    undoEntry(
      selectionNewSessionActionEnabled,
      setSelectionNewSessionActionEnabled,
    ),
    undoEntry(funPhrasesEnabled, setFunPhrasesEnabled),
    ...sidebarListSettings.undoEntries,
    undoEntry(projectCodeNamesEnabled, setProjectCodeNamesEnabled),
    undoEntry(tabTitleActivityEnabled, setTabTitleActivityEnabled),
    undoEntry(composerBeaconEnabled, setComposerBeaconEnabled),
    undoEntry(
      projectCodeNameActivityPulseEnabled,
      setProjectCodeNameActivityPulseEnabled,
    ),
    undoEntry(showConnectionBars, setShowConnectionBars),
  ];
  const undoEntriesRef = useRef(undoEntries);
  undoEntriesRef.current = undoEntries;
  const undoValues = undoEntries.map((entry) => entry.value);
  const restoreUndoState = useCallback((snapshot: unknown[]) => {
    undoEntriesRef.current.forEach((entry, index) => {
      entry.restore(snapshot[index]);
    });
  }, []);
  useSettingsUndoBaseline(undoValues, restoreUndoState);

  const translate = (key: string) => t(key as never);

  useEffect(() => {
    setContentMaxWidthDraft(String(contentMaxWidth));
  }, [contentMaxWidth]);

  useEffect(() => {
    setHoverCardHeightDraft(String(hoverCardMaxHeightPx));
  }, [hoverCardMaxHeightPx]);

  useEffect(() => {
    setGeneratedTitleLengthDraft(String(generatedTitleLength));
  }, [generatedTitleLength]);

  useEffect(() => {
    setOutputFontSizeDraft(formatNumberSetting(outputFontSizePx));
  }, [outputFontSizePx]);

  useEffect(() => {
    setOutputFixedFontSizeOffsetDraft(
      formatNumberSetting(outputFixedFontSizeOffsetPx),
    );
  }, [outputFixedFontSizeOffsetPx]);

  useEffect(() => {
    setOutputThinkingFontSizeOffsetDraft(
      formatNumberSetting(outputThinkingFontSizeOffsetPx),
    );
  }, [outputThinkingFontSizeOffsetPx]);

  useEffect(() => {
    setOutputMathFontSizeOffsetDraft(
      formatNumberSetting(outputMathFontSizeOffsetPx),
    );
  }, [outputMathFontSizeOffsetPx]);

  useEffect(() => {
    setOutputLineSpacingDraft(formatNumberSetting(outputLineSpacingPercent));
  }, [outputLineSpacingPercent]);

  useEffect(() => {
    setOutputVerticalSpacingDraft(
      formatNumberSetting(outputVerticalSpacingPercent),
    );
  }, [outputVerticalSpacingPercent]);

  useEffect(() => {
    setOutputToolPreviewLineCountDraft(
      formatNumberSetting(outputToolPreviewLineCount),
    );
  }, [outputToolPreviewLineCount]);

  const commitContentMaxWidth = () => {
    const parsed = Number.parseInt(contentMaxWidthDraft, 10);
    setContentMaxWidth(
      Number.isFinite(parsed) ? parsed : DEFAULT_CONTENT_MAX_WIDTH_PX,
    );
  };

  const commitHoverCardHeight = () => {
    const parsed = Number(hoverCardHeightDraft);
    setHoverCardMaxHeightPx(
      Number.isFinite(parsed) ? parsed : DEFAULT_HOVERCARD_MAX_HEIGHT_PX,
    );
  };

  const commitGeneratedTitleLength = () => {
    const parsed = Number(generatedTitleLengthDraft);
    setGeneratedTitleLength(
      Number.isFinite(parsed) ? parsed : DEFAULT_GENERATED_TITLE_LENGTH,
    );
  };

  const commitOutputToolPreviewLineCount = () => {
    const parsed = Number(outputToolPreviewLineCountDraft);
    setOutputToolPreviewLineCount(
      Number.isFinite(parsed) ? parsed : DEFAULT_OUTPUT_TOOL_PREVIEW_LINE_COUNT,
    );
  };

  return (
    <SettingsSection
      keywords={[
        "font",
        "typography",
        "text size",
        "line spacing",
        "sidebar layout density compact comfortable spacing",
        "generated titles",
        "conversation view activity previews thinking",
      ]}
    >
      <div className={rowsStyles.group} data-settings-group>
        <SettingsItem
          label={t("appearanceLanguageTitle")}
          description={t("appearanceLanguageDescription")}
          valueText={getLocaleLabel(locale, translate)}
        >
          <Select
            className={styles.select}
            value={locale}
            onChange={(e) =>
              setLocale(e.target.value as (typeof SUPPORTED_LOCALES)[number])
            }
            aria-label={t("appearanceLanguageTitle")}
          >
            {SUPPORTED_LOCALES.map((value) => (
              <option key={value} value={value}>
                {getLocaleLabel(value, translate)}
              </option>
            ))}
          </Select>
        </SettingsItem>
        <SettingsItem
          label={t("appearanceThemeTitle")}
          valueText={getThemeLabel(theme, translate)}
        >
          <SegmentedControl
            aria-label={t("appearanceThemeTitle")}
            options={THEMES.map((themeValue) => ({
              value: themeValue,
              label: getThemeLabel(themeValue, translate),
            }))}
            value={theme}
            onChange={setTheme}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceSettingsIconStyleTitle")}
          description={t("appearanceSettingsIconStyleDescription")}
          valueText={getSettingsIconStyleLabel(settingsIconStyle, translate)}
          className={rowsStyles.itemWideControl}
        >
          <div className={rowsStyles.itemActions}>
            <SegmentedControl
              variant="cards"
              className={styles.settingsIconStyleSelector}
              aria-label={t("appearanceSettingsIconStyleTitle")}
              options={SETTINGS_ICON_STYLES.map((style) => ({
                value: style,
                label: getSettingsIconStyleLabel(style, translate),
                icon: (
                  <span
                    className={`${iconsStyles.icon} ${iconsStyles.iconLocalAccess} ${settingsIconStyleClasses[style]} ${styles.settingsIconStylePreview}`}
                  >
                    {style === "emoji"
                      ? settingsCategoryEmojiIcons["local-access"]
                      : settingsCategoryIcons["local-access"]}
                  </span>
                ),
              }))}
              value={settingsIconStyle}
              onChange={setSettingsIconStyle}
            />
          </div>
        </SettingsItem>
        <SettingsItem
          label={t("appearanceContentWidthTitle")}
          description={t("appearanceContentWidthDescription")}
          className={rowsStyles.itemWideControl}
        >
          <div className={rowsStyles.itemActions}>
            <CommittedRangeInput
              min={MIN_CONTENT_MAX_WIDTH_PX}
              max={MAX_CONTENT_MAX_WIDTH_PX}
              step={10}
              value={contentMaxWidth}
              onDraftChange={(value) => setContentMaxWidthDraft(String(value))}
              onCommit={setContentMaxWidth}
              aria-label={t("appearanceContentWidthTitle")}
            />
            <TextInput
              type="number"
              unit={t("appearanceContentWidthUnit")}
              min={MIN_CONTENT_MAX_WIDTH_PX}
              max={MAX_CONTENT_MAX_WIDTH_PX}
              step={10}
              value={contentMaxWidthDraft}
              onChange={(e) => setContentMaxWidthDraft(e.target.value)}
              onBlur={commitContentMaxWidth}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  commitContentMaxWidth();
                  e.currentTarget.blur();
                }
              }}
              aria-label={t("appearanceContentWidthTitle")}
            />
            <IconButton
              size="small"
              label={t("appearanceContentWidthReset")}
              onClick={() => {
                setContentMaxWidth(DEFAULT_CONTENT_MAX_WIDTH_PX);
                setContentMaxWidthDraft(String(DEFAULT_CONTENT_MAX_WIDTH_PX));
              }}
            >
              ×
            </IconButton>
          </div>
        </SettingsItem>
        <SettingsItem
          label={t("appearanceSidebarSpacingTitle")}
          description={t("appearanceSidebarSpacingDescription")}
          keywords={["sidebar spacing", "layout", "compact", "comfortable"]}
          valueText={getSidebarSpacingLabel(sidebarSpacing, translate)}
          className={rowsStyles.itemWideControl}
        >
          <div className={rowsStyles.itemActions}>
            <SegmentedControl
              aria-label={t("appearanceSidebarSpacingTitle")}
              options={SIDEBAR_SPACINGS.map((spacing) => ({
                value: spacing,
                label: getSidebarSpacingLabel(spacing, translate),
              }))}
              value={sidebarSpacing}
              onChange={setSidebarSpacing}
            />
          </div>
        </SettingsItem>
        <SettingsItem
          label={t("appearanceOutputToolPreviewLinesLabel")}
          className={rowsStyles.itemWideControl}
        >
          <div className={rowsStyles.itemActions}>
            <CommittedRangeInput
              min={OUTPUT_TOOL_PREVIEW_LINE_COUNT_MIN}
              max={OUTPUT_TOOL_PREVIEW_LINE_COUNT_MAX}
              step={OUTPUT_TOOL_PREVIEW_LINE_COUNT_STEP}
              value={outputToolPreviewLineCount}
              onDraftChange={(value) =>
                setOutputToolPreviewLineCountDraft(formatNumberSetting(value))
              }
              onCommit={setOutputToolPreviewLineCount}
              aria-label={t("appearanceOutputToolPreviewLinesLabel")}
            />
            <TextInput
              type="number"
              unit={t("appearanceOutputToolPreviewLinesUnit")}
              min={OUTPUT_TOOL_PREVIEW_LINE_COUNT_MIN}
              max={OUTPUT_TOOL_PREVIEW_LINE_COUNT_MAX}
              step={OUTPUT_TOOL_PREVIEW_LINE_COUNT_STEP}
              value={outputToolPreviewLineCountDraft}
              onChange={(e) =>
                setOutputToolPreviewLineCountDraft(e.target.value)
              }
              onBlur={commitOutputToolPreviewLineCount}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  commitOutputToolPreviewLineCount();
                  e.currentTarget.blur();
                }
              }}
              aria-label={t("appearanceOutputToolPreviewLinesLabel")}
            />
          </div>
        </SettingsItem>
        <SettingsItem
          label={t("appearanceWiderActivityPreviewsTitle")}
          description={t("appearanceWiderActivityPreviewsDescription")}
        >
          <Switch
            checked={widerConversationActivityPreviews}
            onCheckedChange={setWiderConversationActivityPreviews}
            aria-label={t("appearanceWiderActivityPreviewsTitle")}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceTranscriptMarginNavigationTitle")}
          description={t("appearanceTranscriptMarginNavigationDescription")}
          keywords={["margin", "click", "right-click", "outline", "navigation"]}
        >
          <Switch
            checked={transcriptMarginNavigationEnabled}
            onCheckedChange={setTranscriptMarginNavigationEnabled}
            aria-label={t("appearanceTranscriptMarginNavigationTitle")}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceComposerPromptRailTitle")}
          description={t("appearanceComposerPromptRailDescription")}
          keywords={["recent", "prompt", "history", "drag", "rail", "composer"]}
        >
          <Switch
            checked={composerPromptRailEnabled}
            onCheckedChange={setComposerPromptRailEnabled}
            aria-label={t("appearanceComposerPromptRailTitle")}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceSessionRightPaneTitle")}
          description={t("appearanceSessionRightPaneDescription")}
        >
          <Switch
            checked={sessionRightPaneEnabled}
            onCheckedChange={setSessionRightPaneEnabled}
            aria-label={t("appearanceSessionRightPaneTitle")}
          />
        </SettingsItem>
        <SettingsItem
          label={t("projectAppWhileComposing")}
          description={t("appearanceProjectAppComposingDescription")}
          keywords={["project", "app", "new session", "compose"]}
        >
          <Switch
            checked={projectAppComposingEnabled}
            onCheckedChange={setProjectAppComposingEnabled}
            aria-label={t("projectAppWhileComposing")}
          />
        </SettingsItem>
        <FilePreviewSettings />
        <SettingsItem
          label={t("appearancePanelSlideAnimationsTitle")}
          description={t("appearancePanelSlideAnimationsDescription")}
          keywords={[
            "toolbar",
            "sidebar",
            "slide",
            "animation",
            "motion",
            "app",
          ]}
        >
          <Switch
            checked={panelSlideAnimations}
            onCheckedChange={setPanelSlideAnimations}
            aria-label={t("appearancePanelSlideAnimationsTitle")}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceWorkflowTagsTitle")}
          description={t("appearanceWorkflowTagsDescription")}
          doc="topics/workflow-view.md#implemented-v1-contract"
        >
          <Switch
            checked={workflowTagsEnabled}
            onCheckedChange={setWorkflowTagsEnabled}
            aria-label={t("appearanceWorkflowTagsTitle")}
          />
        </SettingsItem>
        <SettingsItem
          label={t("acliCommentarySetting")}
          description={t("acliCommentaryDescription")}
          doc="topics/acli-commentary.md"
        >
          <Switch
            checked={acliCommentaryEnabled}
            onCheckedChange={setAcliCommentaryEnabled}
            aria-label={t("acliCommentarySetting")}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceTabSizeTitle")}
          description={t("appearanceTabSizeDescription")}
          valueText={getTabSizeLabel(tabSize)}
        >
          <SegmentedControl
            aria-label={t("appearanceTabSizeTitle")}
            options={TAB_SIZES.map((size) => ({
              value: size,
              label: getTabSizeLabel(size),
            }))}
            value={tabSize}
            onChange={setTabSize}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceGeneratedTitlesTitle")}
          description={t("appearanceGeneratedTitlesDescription")}
          keywords={[
            t("appearanceGeneratedTitleLengthTitle"),
            t("appearanceGeneratedTitleLengthDescription"),
          ]}
          layout="custom"
          baseClassName={rowsStyles.itemGroup}
        >
          <div className={rowsStyles.itemGroupRow}>
            <div className={rowsStyles.itemInfo} data-settings-info>
              <strong>{t("appearanceGeneratedTitlesTitle")}</strong>
              <p>{t("appearanceGeneratedTitlesDescription")}</p>
            </div>
            <Switch
              checked={generatedTitleEnabled}
              aria-label={t("appearanceGeneratedTitlesTitle")}
              onCheckedChange={setGeneratedTitleEnabled}
            />
          </div>
          {generatedTitleEnabled && (
            <div
              className={`${rowsStyles.itemGroupRow} ${rowsStyles.itemGroupRowField} ${rowsStyles.itemGroupRowWideControl}`}
            >
              <div className={rowsStyles.itemInfo} data-settings-info>
                <strong>{t("appearanceGeneratedTitleLengthTitle")}</strong>
                <p>{t("appearanceGeneratedTitleLengthDescription")}</p>
              </div>
              <div className={rowsStyles.itemActions}>
                <CommittedRangeInput
                  min={GENERATED_TITLE_LENGTH_MIN}
                  max={GENERATED_TITLE_LENGTH_MAX}
                  step={GENERATED_TITLE_LENGTH_STEP}
                  value={generatedTitleLength}
                  onDraftChange={(value) =>
                    setGeneratedTitleLengthDraft(String(value))
                  }
                  onCommit={setGeneratedTitleLength}
                  aria-label={t("appearanceGeneratedTitleLengthTitle")}
                />
                <TextInput
                  type="number"
                  unit={t("appearanceGeneratedTitleLengthUnit")}
                  min={GENERATED_TITLE_LENGTH_MIN}
                  max={GENERATED_TITLE_LENGTH_MAX}
                  step={GENERATED_TITLE_LENGTH_STEP}
                  value={generatedTitleLengthDraft}
                  onChange={(e) => setGeneratedTitleLengthDraft(e.target.value)}
                  onBlur={commitGeneratedTitleLength}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      commitGeneratedTitleLength();
                      e.currentTarget.blur();
                    }
                  }}
                  aria-label={t("appearanceGeneratedTitleLengthTitle")}
                />
                <IconButton
                  size="small"
                  label={t("appearanceGeneratedTitleLengthReset")}
                  onClick={() => {
                    setGeneratedTitleLength(DEFAULT_GENERATED_TITLE_LENGTH);
                    setGeneratedTitleLengthDraft(
                      String(DEFAULT_GENERATED_TITLE_LENGTH),
                    );
                  }}
                >
                  ×
                </IconButton>
              </div>
            </div>
          )}
        </SettingsItem>
        {unicodeProseMathSupported && (
          <SettingsItem
            label={t("appearanceUnicodeMathTitle")}
            description={t("appearanceUnicodeMathDescription")}
          >
            <Switch
              checked={unicodeProseMathEnabled}
              onCheckedChange={setUnicodeProseMathEnabled}
              aria-label={t("appearanceUnicodeMathTitle")}
            />
          </SettingsItem>
        )}
        <SettingsItem
          label={t("appearanceGlossaryHintsTitle")}
          description={t("appearanceGlossaryHintsDescription")}
          doc="topics/glossary-tooltips.md#product-contract"
        >
          <Switch
            checked={glossaryHintsEnabled}
            onCheckedChange={setGlossaryHintsEnabled}
            aria-label={t("appearanceGlossaryHintsTitle")}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceTooltipDelayTitle")}
          description={t("appearanceTooltipDelayDescription")}
          className={`${rowsStyles.itemWideControl} ${rowsStyles.itemTooltipControl}`}
        >
          <div
            className={`${rowsStyles.itemActions} ${rowsStyles.tooltipSettingsActions}`}
          >
            <SegmentedControl
              className={styles.tooltipModeSelector}
              aria-label={t("appearanceTooltipModeTitle")}
              options={[
                { value: "themed", label: t("appearanceTooltipModeThemed") },
                { value: "native", label: t("appearanceTooltipModeNative") },
              ]}
              value={tooltipMode}
              onChange={setTooltipMode}
            />
            <CommittedRangeNumberInput
              id="tooltip-delay"
              min={TOOLTIP_DELAY_MIN_MS}
              max={TOOLTIP_DELAY_MAX_MS}
              step={TOOLTIP_DELAY_STEP_MS}
              value={tooltipDelayMs}
              unit={t("appearanceTooltipDelayUnit")}
              ariaLabel={t("appearanceTooltipDelayTitle")}
              onEdit={() => setTooltipMode("themed")}
              onCommit={setTooltipDelayMs}
            />
            <IconButton
              size="small"
              label={t("appearanceTooltipReset")}
              onClick={() => {
                setTooltipDelayMs(DEFAULT_TOOLTIP_DELAY_MS);
              }}
            >
              ×
            </IconButton>
          </div>
        </SettingsItem>
        <SettingsItem
          label={t("appearanceHoverCardHeightTitle")}
          description={t("appearanceHoverCardHeightDescription")}
          className={rowsStyles.itemWideControl}
        >
          <div className={rowsStyles.itemActions}>
            <CommittedRangeInput
              min={HOVERCARD_MAX_HEIGHT_MIN_PX}
              max={HOVERCARD_MAX_HEIGHT_MAX_PX}
              step={HOVERCARD_MAX_HEIGHT_STEP_PX}
              value={hoverCardMaxHeightPx}
              onDraftChange={(value) => setHoverCardHeightDraft(String(value))}
              onCommit={setHoverCardMaxHeightPx}
              aria-label={t("appearanceHoverCardHeightTitle")}
            />
            <TextInput
              type="number"
              unit={t("appearanceHoverCardHeightUnit")}
              min={HOVERCARD_MAX_HEIGHT_MIN_PX}
              max={HOVERCARD_MAX_HEIGHT_MAX_PX}
              step={HOVERCARD_MAX_HEIGHT_STEP_PX}
              value={hoverCardHeightDraft}
              onChange={(e) => setHoverCardHeightDraft(e.target.value)}
              onBlur={commitHoverCardHeight}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  commitHoverCardHeight();
                  e.currentTarget.blur();
                }
              }}
              aria-label={t("appearanceHoverCardHeightTitle")}
            />
            <span className={styles.settingsHovercardLines}>
              ({hoverCardHeightLines}{" "}
              {hoverCardHeightLines === 1
                ? t("appearanceHoverCardLineUnit")
                : t("appearanceHoverCardLinesUnit")}
              )
            </span>
            <IconButton
              size="small"
              label={t("appearanceHoverCardReset")}
              onClick={() => {
                setHoverCardMaxHeightPx(DEFAULT_HOVERCARD_MAX_HEIGHT_PX);
                setHoverCardHeightDraft(
                  String(DEFAULT_HOVERCARD_MAX_HEIGHT_PX),
                );
              }}
            >
              ×
            </IconButton>
          </div>
        </SettingsItem>
        <SettingsItem
          label={t("appearanceInlineImagesTitle")}
          description={t("appearanceInlineImagesDescription")}
        >
          <Switch
            checked={inlineMediaExpandedByDefault}
            aria-label={t("appearanceInlineImagesTitle")}
            onCheckedChange={setInlineMediaExpandedByDefault}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceImageGalleriesTitle")}
          description={t("appearanceImageGalleriesDescription")}
        >
          <Switch
            aria-label={t("appearanceImageGalleriesTitle")}
            checked={compactMultiImageGalleries}
            onCheckedChange={setCompactMultiImageGalleries}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceProjectPathLinksTitle")}
          description={t("appearanceProjectPathLinksDescription")}
          doc="topics/project-path-links.md#file-link-preferences-and-mentioned-directories"
        >
          <Switch
            aria-label={t("appearanceProjectPathLinksTitle")}
            checked={projectPaths}
            onCheckedChange={(checked) =>
              projectPathLinkStores.projectPaths.set(checked)
            }
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceMentionedDirectoriesTitle")}
          description={t("appearanceMentionedDirectoriesDescription")}
        >
          <Switch
            aria-label={t("appearanceMentionedDirectoriesTitle")}
            checked={mentionedDirectories}
            disabled={!projectPaths}
            onCheckedChange={(checked) =>
              projectPathLinkStores.mentionedDirectories.set(checked)
            }
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceRecentProjectPathLinksTitle")}
          description={t("appearanceRecentProjectPathLinksDescription")}
        >
          <Switch
            aria-label={t("appearanceRecentProjectPathLinksTitle")}
            disabled={!projectPaths}
            checked={recentProjectPathLinksEnabled}
            onCheckedChange={setRecentProjectPathLinksEnabled}
          />
        </SettingsItem>
        <QuoteSelectionActionSettings
          {...quoteReplyButtonSettings}
          {...selectionActionPreferences}
        />
        <SettingsItem
          label={t("appearanceFunPhrasesTitle")}
          description={t("appearanceFunPhrasesDescription")}
        >
          <Switch
            checked={funPhrasesEnabled}
            aria-label={t("appearanceFunPhrasesTitle")}
            onCheckedChange={setFunPhrasesEnabled}
          />
        </SettingsItem>
        <SidebarListSettings {...sidebarListSettings} />
        <SettingsItem
          label={t("appearanceProjectCodeNamesTitle")}
          description={t("appearanceProjectCodeNamesDescription")}
          doc="topics/project-code-names.md#user-visible-contract"
        >
          <Switch
            checked={projectCodeNamesEnabled}
            aria-label={t("appearanceProjectCodeNamesTitle")}
            onCheckedChange={setProjectCodeNamesEnabled}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceTabTitleActivityTitle")}
          description={t("appearanceTabTitleActivityDescription")}
        >
          <div className={rowsStyles.itemActions}>
            <Switch
              checked={tabTitleActivityEnabled}
              aria-label={t("appearanceTabTitleActivityTitle")}
              onCheckedChange={setTabTitleActivityEnabled}
            />
          </div>
        </SettingsItem>
        <SettingsItem
          label={t("appearanceProjectCodeNameActivityPulseTitle")}
          description={t("appearanceProjectCodeNameActivityPulseDescription")}
        >
          <Switch
            checked={projectCodeNameActivityPulseEnabled}
            aria-label={t("appearanceProjectCodeNameActivityPulseTitle")}
            disabled={!projectCodeNamesEnabled || !tabTitleActivityEnabled}
            onCheckedChange={setProjectCodeNameActivityPulseEnabled}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceComposerBeaconTitle")}
          description={t("appearanceComposerBeaconDescription")}
          doc="topics/composer-hotkey-beacon.md#use-and-scope"
        >
          <Switch
            aria-label={t("appearanceComposerBeaconTitle")}
            checked={composerBeaconEnabled}
            onCheckedChange={setComposerBeaconEnabled}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceConnectionBarsTitle")}
          description={t("appearanceConnectionBarsDescription")}
        >
          <Switch
            checked={showConnectionBars}
            aria-label={t("appearanceConnectionBarsTitle")}
            onCheckedChange={setShowConnectionBars}
          />
        </SettingsItem>
        <SettingsItem
          label={t("appearanceToolbarSettingsShortcutTitle")}
          description={t("appearanceToolbarSettingsShortcutDescription")}
        >
          <div className={rowsStyles.itemActions}>
            <Button onClick={() => navigate(`${basePath}/settings/toolbar`)}>
              {t("appearanceToolbarSettingsShortcutAction")}
            </Button>
          </div>
        </SettingsItem>
        <TypographySettings
          fontSizePercent={fontSizePercent}
          setFontSizePercent={setFontSizePercent}
          outputAppearance={outputAppearance}
          typographyCheckpoint={typographyCheckpoint}
          setTypographyCheckpoint={setTypographyCheckpoint}
          outputFontSizeDraft={outputFontSizeDraft}
          setOutputFontSizeDraft={setOutputFontSizeDraft}
          outputThinkingFontSizeOffsetDraft={outputThinkingFontSizeOffsetDraft}
          setOutputThinkingFontSizeOffsetDraft={
            setOutputThinkingFontSizeOffsetDraft
          }
          outputFixedFontSizeOffsetDraft={outputFixedFontSizeOffsetDraft}
          setOutputFixedFontSizeOffsetDraft={setOutputFixedFontSizeOffsetDraft}
          outputMathFontSizeOffsetDraft={outputMathFontSizeOffsetDraft}
          setOutputMathFontSizeOffsetDraft={setOutputMathFontSizeOffsetDraft}
          outputLineSpacingDraft={outputLineSpacingDraft}
          setOutputLineSpacingDraft={setOutputLineSpacingDraft}
          outputVerticalSpacingDraft={outputVerticalSpacingDraft}
          setOutputVerticalSpacingDraft={setOutputVerticalSpacingDraft}
        />
      </div>
    </SettingsSection>
  );
}
