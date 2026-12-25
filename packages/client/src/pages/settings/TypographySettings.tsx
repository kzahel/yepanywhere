import { AppearanceFontPicker } from "./AppearanceFontPicker";
import { TypographySpecimen } from "./TypographySpecimen";
import rowsStyles from "./SettingsRows.module.css";
import { Button } from "../../components/ui/Button";
import { TextInput } from "../../components/ui/Field";
import {
  UI_FONT_SCALE_MAX_PERCENT,
  UI_FONT_SCALE_MIN_PERCENT,
  UI_FONT_SCALE_PRESETS,
  UI_FONT_SCALE_SLIDER_MAX_PERCENT,
  UI_FONT_SCALE_SLIDER_MIN_PERCENT,
  UI_FONT_SCALE_STEP_PERCENT,
} from "../../hooks/useFontSize";
import {
  DEFAULT_OUTPUT_FIXED_FONT_SIZE_OFFSET_PX,
  DEFAULT_OUTPUT_FONT_SIZE_PX,
  DEFAULT_OUTPUT_LINE_SPACING_PERCENT,
  DEFAULT_OUTPUT_MATH_FONT_SIZE_OFFSET_PX,
  DEFAULT_OUTPUT_THINKING_FONT_SIZE_OFFSET_PX,
  DEFAULT_OUTPUT_VERTICAL_SPACING_PERCENT,
  OUTPUT_FIXED_FONT_SIZE_OFFSET_MAX_PX,
  OUTPUT_FIXED_FONT_SIZE_OFFSET_MIN_PX,
  OUTPUT_FIXED_FONT_SIZE_OFFSET_STEP_PX,
  OUTPUT_FONT_SIZE_MAX_PX,
  OUTPUT_FONT_SIZE_MIN_PX,
  OUTPUT_FONT_SIZE_PRESETS,
  OUTPUT_FONT_SIZE_STEP_PX,
  OUTPUT_LINE_SPACING_MAX_PERCENT,
  OUTPUT_LINE_SPACING_MIN_PERCENT,
  OUTPUT_LINE_SPACING_STEP_PERCENT,
  OUTPUT_MATH_FONT_SIZE_OFFSET_MAX_PX,
  OUTPUT_MATH_FONT_SIZE_OFFSET_MIN_PX,
  OUTPUT_MATH_FONT_SIZE_OFFSET_STEP_PX,
  OUTPUT_THINKING_FONT_SIZE_OFFSET_MAX_PX,
  OUTPUT_THINKING_FONT_SIZE_OFFSET_MIN_PX,
  OUTPUT_THINKING_FONT_SIZE_OFFSET_STEP_PX,
  OUTPUT_VERTICAL_SPACING_MAX_PERCENT,
  OUTPUT_VERTICAL_SPACING_MIN_PERCENT,
  OUTPUT_VERTICAL_SPACING_STEP_PERCENT,
  USER_TURN_FONT_SIZE_OFFSET_MAX_PX,
  USER_TURN_FONT_SIZE_OFFSET_MIN_PX,
  USER_TURN_FONT_SIZE_OFFSET_STEP_PX,
  TOOLTIP_FONT_SIZE_OFFSET_MAX_PX,
  TOOLTIP_FONT_SIZE_OFFSET_MIN_PX,
  TOOLTIP_FONT_SIZE_OFFSET_STEP_PX,
  type OutputAppearanceSnapshot,
  type useOutputAppearance,
} from "../../hooks/useOutputAppearance";
import { SettingsItem } from "./SettingsItem";
import { useI18n } from "../../i18n";
import styles from "./AppearanceSettings.module.css";
import { CommittedRangeInput } from "../../components/ui/CommittedRangeInput";
import { CommittedRangeNumberInput } from "../../components/ui/CommittedRangeNumberInput";
import { TypographySettingsHeading } from "./TypographySettingsHeading";

export const formatNumberSetting = (value: number): string => String(value);

interface TypographyCheckpoint {
  fontSizePercent: number;
  output: OutputAppearanceSnapshot;
}

interface TypographySettingsProps {
  fontSizePercent: number;
  setFontSizePercent: (percent: number) => void;
  outputAppearance: ReturnType<typeof useOutputAppearance>;
  typographyCheckpoint: TypographyCheckpoint;
  setTypographyCheckpoint: (checkpoint: TypographyCheckpoint) => void;
  outputFontSizeDraft: string;
  setOutputFontSizeDraft: (draft: string) => void;
  outputThinkingFontSizeOffsetDraft: string;
  setOutputThinkingFontSizeOffsetDraft: (draft: string) => void;
  outputFixedFontSizeOffsetDraft: string;
  setOutputFixedFontSizeOffsetDraft: (draft: string) => void;
  outputMathFontSizeOffsetDraft: string;
  setOutputMathFontSizeOffsetDraft: (draft: string) => void;
  outputLineSpacingDraft: string;
  setOutputLineSpacingDraft: (draft: string) => void;
  outputVerticalSpacingDraft: string;
  setOutputVerticalSpacingDraft: (draft: string) => void;
}

/**
 * Typography card. The pane owns the draft state so its header Undo can
 * re-sync each draft along with the preference it restores.
 */
export function TypographySettings({
  fontSizePercent,
  setFontSizePercent,
  outputAppearance,
  typographyCheckpoint,
  setTypographyCheckpoint,
  outputFontSizeDraft,
  setOutputFontSizeDraft,
  outputThinkingFontSizeOffsetDraft,
  setOutputThinkingFontSizeOffsetDraft,
  outputFixedFontSizeOffsetDraft,
  setOutputFixedFontSizeOffsetDraft,
  outputMathFontSizeOffsetDraft,
  setOutputMathFontSizeOffsetDraft,
  outputLineSpacingDraft,
  setOutputLineSpacingDraft,
  outputVerticalSpacingDraft,
  setOutputVerticalSpacingDraft,
}: TypographySettingsProps) {
  const { t } = useI18n();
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
    restoreOutputAppearance,
    resetOutputAppearance,
  } = outputAppearance;
  const typographyMatchesCheckpoint =
    fontSizePercent === typographyCheckpoint.fontSizePercent &&
    JSON.stringify(outputAppearanceSnapshot) ===
      JSON.stringify(typographyCheckpoint.output);

  const commitOutputFontSize = () => {
    const parsed = Number(outputFontSizeDraft);
    setOutputFontSizePx(
      Number.isFinite(parsed) ? parsed : DEFAULT_OUTPUT_FONT_SIZE_PX,
    );
  };

  const commitOutputFixedFontSizeOffset = () => {
    const parsed = Number(outputFixedFontSizeOffsetDraft);
    setOutputFixedFontSizeOffsetPx(
      Number.isFinite(parsed)
        ? parsed
        : DEFAULT_OUTPUT_FIXED_FONT_SIZE_OFFSET_PX,
    );
  };

  const commitOutputThinkingFontSizeOffset = () => {
    const parsed = Number(outputThinkingFontSizeOffsetDraft);
    setOutputThinkingFontSizeOffsetPx(
      Number.isFinite(parsed)
        ? parsed
        : DEFAULT_OUTPUT_THINKING_FONT_SIZE_OFFSET_PX,
    );
  };

  const commitOutputMathFontSizeOffset = () => {
    const parsed = Number(outputMathFontSizeOffsetDraft);
    setOutputMathFontSizeOffsetPx(
      Number.isFinite(parsed)
        ? parsed
        : DEFAULT_OUTPUT_MATH_FONT_SIZE_OFFSET_PX,
    );
  };

  const commitOutputLineSpacing = () => {
    const parsed = Number(outputLineSpacingDraft);
    setOutputLineSpacingPercent(
      Number.isFinite(parsed) ? parsed : DEFAULT_OUTPUT_LINE_SPACING_PERCENT,
    );
  };

  const commitOutputVerticalSpacing = () => {
    const parsed = Number(outputVerticalSpacingDraft);
    setOutputVerticalSpacingPercent(
      Number.isFinite(parsed)
        ? parsed
        : DEFAULT_OUTPUT_VERTICAL_SPACING_PERCENT,
    );
  };

  return (
    <SettingsItem
      label={t("appearanceOutputTypographyTitle")}
      keywords={[
        t("appearanceOutputUiFontLabel"),
        t("appearanceTitleFontLabel"),
        t("appearanceFontSizeTitle"),
        t("appearanceUserTurnSizeOffsetLabel"),
        t("appearanceTooltipSizeOffsetLabel"),
        t("appearanceOutputFontLabel"),
        t("appearanceOutputFontSizeLabel"),
        t("appearanceOutputThinkingSizeOffsetLabel"),
        t("appearanceOutputFixedFontLabel"),
        t("appearanceOutputFixedSizeOffsetLabel"),
        t("appearanceOutputMathSizeOffsetLabel"),
        t("appearanceOutputLineSpacingLabel"),
        t("appearanceOutputVerticalSpacingLabel"),
      ]}
      layout="custom"
      className={styles.settings}
      data-output-appearance
    >
      <div className={styles.panel}>
        <div className={styles.controls}>
          <TypographySettingsHeading />
          <AppearanceFontPicker
            label={t("appearanceOutputUiFontLabel")}
            value={outputUiFont}
            onChange={setOutputUiFont}
            webFont={outputUiWebFont}
            onWebFontChange={setOutputUiWebFont}
          />
          <AppearanceFontPicker
            label={t("appearanceTitleFontLabel")}
            value={titleFont}
            onChange={setTitleFont}
            onClear={() => setTitleFont(null)}
            webFont={titleWebFont}
            onWebFontChange={setTitleWebFont}
          />

          <label className={styles.control} htmlFor="ui-font-scale">
            <span className={styles.label}>{t("appearanceFontSizeTitle")}</span>
            <CommittedRangeNumberInput
              id="ui-font-scale"
              min={UI_FONT_SCALE_SLIDER_MIN_PERCENT}
              max={UI_FONT_SCALE_SLIDER_MAX_PERCENT}
              numberMin={UI_FONT_SCALE_MIN_PERCENT}
              numberMax={UI_FONT_SCALE_MAX_PERCENT}
              step={UI_FONT_SCALE_STEP_PERCENT}
              value={fontSizePercent}
              unit="%"
              list="ui-font-scale-presets"
              ariaLabel={t("appearanceFontSizeTitle")}
              snapTextToStep={false}
              onCommit={setFontSizePercent}
            />
          </label>
          <datalist id="ui-font-scale-presets">
            {UI_FONT_SCALE_PRESETS.map((percent) => (
              <option key={percent} value={percent} label={`${percent}%`} />
            ))}
          </datalist>
          <label
            className={styles.control}
            htmlFor="user-turn-font-size-offset"
          >
            <span className={styles.label}>
              {t("appearanceUserTurnSizeOffsetLabel")}
            </span>
            <CommittedRangeNumberInput
              id="user-turn-font-size-offset"
              min={USER_TURN_FONT_SIZE_OFFSET_MIN_PX}
              max={USER_TURN_FONT_SIZE_OFFSET_MAX_PX}
              step={USER_TURN_FONT_SIZE_OFFSET_STEP_PX}
              value={userTurnFontSizeOffsetPx}
              unit="px"
              ariaLabel={t("appearanceUserTurnSizeOffsetLabel")}
              onCommit={setUserTurnFontSizeOffsetPx}
            />
          </label>
          <label className={styles.control} htmlFor="tooltip-font-size-offset">
            <span className={styles.label}>
              {t("appearanceTooltipSizeOffsetLabel")}
            </span>
            <CommittedRangeNumberInput
              id="tooltip-font-size-offset"
              min={TOOLTIP_FONT_SIZE_OFFSET_MIN_PX}
              max={TOOLTIP_FONT_SIZE_OFFSET_MAX_PX}
              step={TOOLTIP_FONT_SIZE_OFFSET_STEP_PX}
              value={tooltipFontSizeOffsetPx}
              unit="px"
              ariaLabel={t("appearanceTooltipSizeOffsetLabel")}
              onCommit={setTooltipFontSizeOffsetPx}
            />
          </label>
          <AppearanceFontPicker
            label={t("appearanceOutputFontLabel")}
            value={outputFont}
            onChange={setOutputFont}
            webFont={outputWebFont}
            onWebFontChange={setOutputWebFont}
          />

          <label className={styles.control} htmlFor="output-font-size">
            <span className={styles.label}>
              {t("appearanceOutputFontSizeLabel")}
            </span>
            <span
              className={rowsStyles.outputAppearanceSliderRow}
              data-range-number
            >
              <CommittedRangeInput
                id="output-font-size"
                min={OUTPUT_FONT_SIZE_MIN_PX}
                max={OUTPUT_FONT_SIZE_MAX_PX}
                step={OUTPUT_FONT_SIZE_STEP_PX}
                value={outputFontSizePx}
                list="output-font-size-presets"
                onDraftChange={(value) =>
                  setOutputFontSizeDraft(formatNumberSetting(value))
                }
                onCommit={setOutputFontSizePx}
              />
              <TextInput
                type="number"
                unit="px"
                min={OUTPUT_FONT_SIZE_MIN_PX}
                max={OUTPUT_FONT_SIZE_MAX_PX}
                step={OUTPUT_FONT_SIZE_STEP_PX}
                value={outputFontSizeDraft}
                onChange={(e) => setOutputFontSizeDraft(e.target.value)}
                onBlur={commitOutputFontSize}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitOutputFontSize();
                    e.currentTarget.blur();
                  }
                }}
                aria-label={t("appearanceOutputFontSizeLabel")}
              />
            </span>
          </label>
          <datalist id="output-font-size-presets">
            {OUTPUT_FONT_SIZE_PRESETS.map((preset) => (
              <option
                key={preset.value}
                value={preset.value}
                label={preset.label}
              />
            ))}
          </datalist>

          <label
            className={styles.control}
            htmlFor="output-thinking-size-offset"
          >
            <span className={styles.label}>
              {t("appearanceOutputThinkingSizeOffsetLabel")}
            </span>
            <span
              className={rowsStyles.outputAppearanceSliderRow}
              data-range-number
            >
              <CommittedRangeInput
                id="output-thinking-size-offset"
                min={OUTPUT_THINKING_FONT_SIZE_OFFSET_MIN_PX}
                max={OUTPUT_THINKING_FONT_SIZE_OFFSET_MAX_PX}
                step={OUTPUT_THINKING_FONT_SIZE_OFFSET_STEP_PX}
                value={outputThinkingFontSizeOffsetPx}
                onDraftChange={(value) =>
                  setOutputThinkingFontSizeOffsetDraft(
                    formatNumberSetting(value),
                  )
                }
                onCommit={setOutputThinkingFontSizeOffsetPx}
              />
              <TextInput
                type="number"
                unit="px"
                min={OUTPUT_THINKING_FONT_SIZE_OFFSET_MIN_PX}
                max={OUTPUT_THINKING_FONT_SIZE_OFFSET_MAX_PX}
                step={OUTPUT_THINKING_FONT_SIZE_OFFSET_STEP_PX}
                value={outputThinkingFontSizeOffsetDraft}
                onChange={(e) =>
                  setOutputThinkingFontSizeOffsetDraft(e.target.value)
                }
                onBlur={commitOutputThinkingFontSizeOffset}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitOutputThinkingFontSizeOffset();
                    e.currentTarget.blur();
                  }
                }}
                aria-label={t("appearanceOutputThinkingSizeOffsetLabel")}
              />
            </span>
          </label>

          <AppearanceFontPicker
            kind="fixed"
            label={t("appearanceOutputFixedFontLabel")}
            value={outputFixedFont}
            onChange={setOutputFixedFont}
            webFont={outputFixedWebFont}
            onWebFontChange={setOutputFixedWebFont}
          />

          <label className={styles.control} htmlFor="output-fixed-size-offset">
            <span className={styles.label}>
              {t("appearanceOutputFixedSizeOffsetLabel")}
            </span>
            <span
              className={rowsStyles.outputAppearanceSliderRow}
              data-range-number
            >
              <CommittedRangeInput
                id="output-fixed-size-offset"
                min={OUTPUT_FIXED_FONT_SIZE_OFFSET_MIN_PX}
                max={OUTPUT_FIXED_FONT_SIZE_OFFSET_MAX_PX}
                step={OUTPUT_FIXED_FONT_SIZE_OFFSET_STEP_PX}
                value={outputFixedFontSizeOffsetPx}
                onDraftChange={(value) =>
                  setOutputFixedFontSizeOffsetDraft(formatNumberSetting(value))
                }
                onCommit={setOutputFixedFontSizeOffsetPx}
              />
              <TextInput
                type="number"
                unit="px"
                min={OUTPUT_FIXED_FONT_SIZE_OFFSET_MIN_PX}
                max={OUTPUT_FIXED_FONT_SIZE_OFFSET_MAX_PX}
                step={OUTPUT_FIXED_FONT_SIZE_OFFSET_STEP_PX}
                value={outputFixedFontSizeOffsetDraft}
                onChange={(e) =>
                  setOutputFixedFontSizeOffsetDraft(e.target.value)
                }
                onBlur={commitOutputFixedFontSizeOffset}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitOutputFixedFontSizeOffset();
                    e.currentTarget.blur();
                  }
                }}
                aria-label={t("appearanceOutputFixedSizeOffsetLabel")}
              />
            </span>
          </label>

          <label className={styles.control} htmlFor="output-math-size-offset">
            <span className={styles.label}>
              {t("appearanceOutputMathSizeOffsetLabel")}
            </span>
            <span
              className={rowsStyles.outputAppearanceSliderRow}
              data-range-number
            >
              <CommittedRangeInput
                id="output-math-size-offset"
                min={OUTPUT_MATH_FONT_SIZE_OFFSET_MIN_PX}
                max={OUTPUT_MATH_FONT_SIZE_OFFSET_MAX_PX}
                step={OUTPUT_MATH_FONT_SIZE_OFFSET_STEP_PX}
                value={outputMathFontSizeOffsetPx}
                onDraftChange={(value) =>
                  setOutputMathFontSizeOffsetDraft(formatNumberSetting(value))
                }
                onCommit={setOutputMathFontSizeOffsetPx}
              />
              <TextInput
                type="number"
                unit="px"
                min={OUTPUT_MATH_FONT_SIZE_OFFSET_MIN_PX}
                max={OUTPUT_MATH_FONT_SIZE_OFFSET_MAX_PX}
                step={OUTPUT_MATH_FONT_SIZE_OFFSET_STEP_PX}
                value={outputMathFontSizeOffsetDraft}
                onChange={(e) =>
                  setOutputMathFontSizeOffsetDraft(e.target.value)
                }
                onBlur={commitOutputMathFontSizeOffset}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitOutputMathFontSizeOffset();
                    e.currentTarget.blur();
                  }
                }}
                aria-label={t("appearanceOutputMathSizeOffsetLabel")}
              />
            </span>
          </label>

          <label className={styles.control} htmlFor="output-line-spacing">
            <span className={styles.label}>
              {t("appearanceOutputLineSpacingLabel")}
            </span>
            <span
              className={rowsStyles.outputAppearanceSliderRow}
              data-range-number
            >
              <CommittedRangeInput
                id="output-line-spacing"
                min={OUTPUT_LINE_SPACING_MIN_PERCENT}
                max={OUTPUT_LINE_SPACING_MAX_PERCENT}
                step={OUTPUT_LINE_SPACING_STEP_PERCENT}
                value={outputLineSpacingPercent}
                onDraftChange={(value) =>
                  setOutputLineSpacingDraft(formatNumberSetting(value))
                }
                onCommit={setOutputLineSpacingPercent}
              />
              <TextInput
                type="number"
                unit="%"
                min={OUTPUT_LINE_SPACING_MIN_PERCENT}
                max={OUTPUT_LINE_SPACING_MAX_PERCENT}
                step={OUTPUT_LINE_SPACING_STEP_PERCENT}
                value={outputLineSpacingDraft}
                onChange={(e) => setOutputLineSpacingDraft(e.target.value)}
                onBlur={commitOutputLineSpacing}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitOutputLineSpacing();
                    e.currentTarget.blur();
                  }
                }}
                aria-label={t("appearanceOutputLineSpacingLabel")}
              />
            </span>
          </label>

          <label className={styles.control} htmlFor="output-vertical-spacing">
            <span className={styles.label}>
              {t("appearanceOutputVerticalSpacingLabel")}
            </span>
            <span
              className={rowsStyles.outputAppearanceSliderRow}
              data-range-number
            >
              <CommittedRangeInput
                id="output-vertical-spacing"
                min={OUTPUT_VERTICAL_SPACING_MIN_PERCENT}
                max={OUTPUT_VERTICAL_SPACING_MAX_PERCENT}
                step={OUTPUT_VERTICAL_SPACING_STEP_PERCENT}
                value={outputVerticalSpacingPercent}
                onDraftChange={(value) =>
                  setOutputVerticalSpacingDraft(formatNumberSetting(value))
                }
                onCommit={setOutputVerticalSpacingPercent}
              />
              <TextInput
                type="number"
                unit="%"
                min={OUTPUT_VERTICAL_SPACING_MIN_PERCENT}
                max={OUTPUT_VERTICAL_SPACING_MAX_PERCENT}
                step={OUTPUT_VERTICAL_SPACING_STEP_PERCENT}
                value={outputVerticalSpacingDraft}
                onChange={(e) => setOutputVerticalSpacingDraft(e.target.value)}
                onBlur={commitOutputVerticalSpacing}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    commitOutputVerticalSpacing();
                    e.currentTarget.blur();
                  }
                }}
                aria-label={t("appearanceOutputVerticalSpacingLabel")}
              />
            </span>
          </label>
        </div>

        <div className={styles.specimen}>
          <div className={styles.specimenHeader}>
            <span className={styles.specimenLabel}>
              {t("appearanceOutputSpecimenLabel")}
            </span>
            <div className={styles.specimenActions}>
              <Button
                size="small"
                variant="secondary"
                disabled={typographyMatchesCheckpoint}
                onClick={() =>
                  setTypographyCheckpoint({
                    fontSizePercent,
                    output: outputAppearanceSnapshot,
                  })
                }
              >
                {t("appearanceOutputTypographyCheckpoint")}
              </Button>
              <Button
                size="small"
                variant="secondary"
                disabled={typographyMatchesCheckpoint}
                onClick={() => {
                  setFontSizePercent(typographyCheckpoint.fontSizePercent);
                  restoreOutputAppearance(typographyCheckpoint.output);
                }}
              >
                {t("appearanceOutputTypographyRevert")}
              </Button>
              <Button
                size="small"
                variant="ghost"
                onClick={resetOutputAppearance}
              >
                {t("appearanceOutputTypographyReset")}
              </Button>
            </div>
          </div>
          <TypographySpecimen />
        </div>
      </div>
    </SettingsItem>
  );
}
