import { useCallback, useEffect, useState } from "react";
import { UI_KEYS } from "../lib/storageKeys";
import {
  buildWebFontVariationStyle,
  DEFAULT_FIXED_WEBFONT_CONFIG,
  DEFAULT_WEBFONT_CONFIG,
  ensureWebFontLoaded,
  getCachedWebFontResult,
  getWebFontStack,
  normalizeWebFontConfig,
  type WebFontConfig,
} from "../lib/webFontLoader";

export type { WebFontConfig };

export type OutputProseFont =
  | "system"
  | "source-serif-4"
  | "inter"
  | "alegreya-sans"
  | "webfont";
export type OutputFixedFont =
  | "system"
  | "iosevka"
  | "ibm-plex-mono"
  | "fira-mono"
  | "webfont";

export const OUTPUT_APPEARANCE_CHANGE_EVENT = "yep-output-appearance-change";

export const OUTPUT_PROSE_FONTS: OutputProseFont[] = [
  "system",
  "inter",
  "alegreya-sans",
  "source-serif-4",
  "webfont",
];

export const OUTPUT_FIXED_FONTS: OutputFixedFont[] = [
  "system",
  "ibm-plex-mono",
  "fira-mono",
  "iosevka",
  "webfont",
];

export const OUTPUT_FONT_SIZE_MIN_PX = 11;
export const OUTPUT_FONT_SIZE_MAX_PX = 20;
export const OUTPUT_FONT_SIZE_STEP_PX = 0.5;
export const DEFAULT_OUTPUT_FONT_SIZE_PX = 15;

export const OUTPUT_FONT_SIZE_PRESETS = [
  { value: 11, label: "S" },
  { value: 13, label: "D" },
  { value: 15, label: "L" },
  { value: 17, label: "XL" },
] as const;

export const OUTPUT_THINKING_FONT_SIZE_OFFSET_MIN_PX = -3;
export const OUTPUT_THINKING_FONT_SIZE_OFFSET_MAX_PX = 2;
export const OUTPUT_THINKING_FONT_SIZE_OFFSET_STEP_PX = 0.5;
export const DEFAULT_OUTPUT_THINKING_FONT_SIZE_OFFSET_PX = -1;
const OUTPUT_THINKING_FONT_SIZE_MIN_PX = 10;

export const OUTPUT_MATH_FONT_SIZE_OFFSET_MIN_PX = -2;
export const OUTPUT_MATH_FONT_SIZE_OFFSET_MAX_PX = 4;
export const OUTPUT_MATH_FONT_SIZE_OFFSET_STEP_PX = 0.5;
export const DEFAULT_OUTPUT_MATH_FONT_SIZE_OFFSET_PX = 1;

export const OUTPUT_FIXED_FONT_SIZE_OFFSET_MIN_PX = -3;
export const OUTPUT_FIXED_FONT_SIZE_OFFSET_MAX_PX = 3;
export const OUTPUT_FIXED_FONT_SIZE_OFFSET_STEP_PX = 0.5;
export const DEFAULT_OUTPUT_FIXED_FONT_SIZE_OFFSET_PX = 0;

export const USER_TURN_FONT_SIZE_OFFSET_MIN_PX = -3;
export const USER_TURN_FONT_SIZE_OFFSET_MAX_PX = 6;
export const USER_TURN_FONT_SIZE_OFFSET_STEP_PX = 0.5;
export const DEFAULT_USER_TURN_FONT_SIZE_OFFSET_PX = 0;

export const TOOLTIP_FONT_SIZE_OFFSET_MIN_PX = -3;
export const TOOLTIP_FONT_SIZE_OFFSET_MAX_PX = 6;
export const TOOLTIP_FONT_SIZE_OFFSET_STEP_PX = 0.5;
export const DEFAULT_TOOLTIP_FONT_SIZE_OFFSET_PX = 0;

export const OUTPUT_LINE_SPACING_MIN_PERCENT = -30;
export const OUTPUT_LINE_SPACING_MAX_PERCENT = 50;
export const OUTPUT_LINE_SPACING_STEP_PERCENT = 1;
export const DEFAULT_OUTPUT_LINE_SPACING_PERCENT = 0;

export const OUTPUT_VERTICAL_SPACING_MIN_PERCENT = -40;
export const OUTPUT_VERTICAL_SPACING_MAX_PERCENT = 70;
export const OUTPUT_VERTICAL_SPACING_STEP_PERCENT = 1;
export const DEFAULT_OUTPUT_VERTICAL_SPACING_PERCENT = 0;
export const OUTPUT_TOOL_PREVIEW_LINE_COUNT_MIN = 1;
export const OUTPUT_TOOL_PREVIEW_LINE_COUNT_MAX = 8;
export const OUTPUT_TOOL_PREVIEW_LINE_COUNT_STEP = 1;
export const DEFAULT_OUTPUT_TOOL_PREVIEW_LINE_COUNT = 2;
const SOURCE_SERIF_4_OUTPUT_OPSZ_MIN = 8;
const SOURCE_SERIF_4_OUTPUT_OPSZ_MAX = 20;

export interface OutputAppearanceSnapshot {
  font: OutputProseFont;
  fontWebFont: WebFontConfig;
  uiFont: OutputProseFont;
  uiWebFont: WebFontConfig;
  titleFont: OutputProseFont | null;
  titleWebFont: WebFontConfig;
  userTurnFontSizeOffsetPx: number;
  tooltipFontSizeOffsetPx: number;
  fontSizePx: number;
  fixedFont: OutputFixedFont;
  fixedWebFont: WebFontConfig;
  fixedFontSizeOffsetPx: number;
  thinkingFontSizeOffsetPx: number;
  mathFontSizeOffsetPx: number;
  lineSpacingPercent: number;
  verticalSpacingPercent: number;
  toolPreviewLineCount: number;
}

type OutputAppearance = OutputAppearanceSnapshot;

const DEFAULT_OUTPUT_APPEARANCE: OutputAppearance = {
  font: "system",
  fontWebFont: { ...DEFAULT_WEBFONT_CONFIG },
  uiFont: "system",
  uiWebFont: { ...DEFAULT_WEBFONT_CONFIG },
  titleFont: null,
  titleWebFont: { ...DEFAULT_WEBFONT_CONFIG },
  userTurnFontSizeOffsetPx: DEFAULT_USER_TURN_FONT_SIZE_OFFSET_PX,
  tooltipFontSizeOffsetPx: DEFAULT_TOOLTIP_FONT_SIZE_OFFSET_PX,
  fontSizePx: DEFAULT_OUTPUT_FONT_SIZE_PX,
  fixedFont: "system",
  fixedWebFont: { ...DEFAULT_FIXED_WEBFONT_CONFIG },
  fixedFontSizeOffsetPx: DEFAULT_OUTPUT_FIXED_FONT_SIZE_OFFSET_PX,
  thinkingFontSizeOffsetPx: DEFAULT_OUTPUT_THINKING_FONT_SIZE_OFFSET_PX,
  mathFontSizeOffsetPx: DEFAULT_OUTPUT_MATH_FONT_SIZE_OFFSET_PX,
  lineSpacingPercent: DEFAULT_OUTPUT_LINE_SPACING_PERCENT,
  verticalSpacingPercent: DEFAULT_OUTPUT_VERTICAL_SPACING_PERCENT,
  toolPreviewLineCount: DEFAULT_OUTPUT_TOOL_PREVIEW_LINE_COUNT,
};

const outputFontStacks: Record<Exclude<OutputProseFont, "webfont">, string> = {
  system: "var(--font-sans)",
  inter: "var(--font-output-inter)",
  "alegreya-sans": "var(--font-output-alegreya-sans)",
  "source-serif-4": "var(--font-output-serif)",
};

function resolveProseFontStack(
  font: OutputProseFont,
  webFont: WebFontConfig,
): string {
  if (font === "webfont") return getWebFontStack(webFont);
  return outputFontStacks[font];
}

const outputFixedFontStacks: Record<
  Exclude<OutputFixedFont, "webfont">,
  string
> = {
  system: "var(--font-mono-system)",
  iosevka: "var(--font-mono-iosevka)",
  "ibm-plex-mono": "var(--font-mono-ibm-plex)",
  "fira-mono": "var(--font-mono-fira)",
};

function resolveFixedFontStack(
  font: OutputFixedFont,
  webFont: WebFontConfig,
): string {
  if (font === "webfont") {
    return getWebFontStack(webFont, "var(--font-mono-system)");
  }
  return outputFixedFontStacks[font];
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function roundToStep(value: number, step: number): number {
  return Number((Math.round(value / step) * step).toFixed(2));
}

function normalizeOutputFont(value: string | null): OutputProseFont {
  return value && OUTPUT_PROSE_FONTS.includes(value as OutputProseFont)
    ? (value as OutputProseFont)
    : "system";
}

function normalizeOutputFixedFont(value: string | null): OutputFixedFont {
  return value && OUTPUT_FIXED_FONTS.includes(value as OutputFixedFont)
    ? (value as OutputFixedFont)
    : "system";
}

function normalizeFontSize(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_OUTPUT_FONT_SIZE_PX;
  return clamp(
    roundToStep(value, OUTPUT_FONT_SIZE_STEP_PX),
    OUTPUT_FONT_SIZE_MIN_PX,
    OUTPUT_FONT_SIZE_MAX_PX,
  );
}

function normalizeThinkingFontSizeOffset(value: number): number {
  if (!Number.isFinite(value))
    return DEFAULT_OUTPUT_THINKING_FONT_SIZE_OFFSET_PX;
  return clamp(
    roundToStep(value, OUTPUT_THINKING_FONT_SIZE_OFFSET_STEP_PX),
    OUTPUT_THINKING_FONT_SIZE_OFFSET_MIN_PX,
    OUTPUT_THINKING_FONT_SIZE_OFFSET_MAX_PX,
  );
}

function normalizeMathFontSizeOffset(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_OUTPUT_MATH_FONT_SIZE_OFFSET_PX;
  return clamp(
    roundToStep(value, OUTPUT_MATH_FONT_SIZE_OFFSET_STEP_PX),
    OUTPUT_MATH_FONT_SIZE_OFFSET_MIN_PX,
    OUTPUT_MATH_FONT_SIZE_OFFSET_MAX_PX,
  );
}

function normalizeFixedFontSizeOffset(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_OUTPUT_FIXED_FONT_SIZE_OFFSET_PX;
  return clamp(
    roundToStep(value, OUTPUT_FIXED_FONT_SIZE_OFFSET_STEP_PX),
    OUTPUT_FIXED_FONT_SIZE_OFFSET_MIN_PX,
    OUTPUT_FIXED_FONT_SIZE_OFFSET_MAX_PX,
  );
}

function normalizeUserTurnFontSizeOffset(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_USER_TURN_FONT_SIZE_OFFSET_PX;
  return clamp(
    roundToStep(value, USER_TURN_FONT_SIZE_OFFSET_STEP_PX),
    USER_TURN_FONT_SIZE_OFFSET_MIN_PX,
    USER_TURN_FONT_SIZE_OFFSET_MAX_PX,
  );
}

function normalizeTooltipFontSizeOffset(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_TOOLTIP_FONT_SIZE_OFFSET_PX;
  return clamp(
    roundToStep(value, TOOLTIP_FONT_SIZE_OFFSET_STEP_PX),
    TOOLTIP_FONT_SIZE_OFFSET_MIN_PX,
    TOOLTIP_FONT_SIZE_OFFSET_MAX_PX,
  );
}

function normalizeVerticalSpacingPercent(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_OUTPUT_VERTICAL_SPACING_PERCENT;
  return clamp(
    roundToStep(value, OUTPUT_VERTICAL_SPACING_STEP_PERCENT),
    OUTPUT_VERTICAL_SPACING_MIN_PERCENT,
    OUTPUT_VERTICAL_SPACING_MAX_PERCENT,
  );
}

function normalizeLineSpacingPercent(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_OUTPUT_LINE_SPACING_PERCENT;
  return clamp(
    roundToStep(value, OUTPUT_LINE_SPACING_STEP_PERCENT),
    OUTPUT_LINE_SPACING_MIN_PERCENT,
    OUTPUT_LINE_SPACING_MAX_PERCENT,
  );
}

function normalizeToolPreviewLineCount(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_OUTPUT_TOOL_PREVIEW_LINE_COUNT;
  return clamp(
    roundToStep(value, OUTPUT_TOOL_PREVIEW_LINE_COUNT_STEP),
    OUTPUT_TOOL_PREVIEW_LINE_COUNT_MIN,
    OUTPUT_TOOL_PREVIEW_LINE_COUNT_MAX,
  );
}

function deriveFontRelativePx(fontSizePx: number, percent: number): number {
  return Number(((fontSizePx * percent) / 100).toFixed(2));
}

function deriveOffsetFontSizePx(
  fontSizePx: number,
  offsetPx: number,
  minPx: number,
): number {
  return Number(Math.max(minPx, fontSizePx + offsetPx).toFixed(2));
}

function deriveThinkingFontSizePx(
  fontSizePx: number,
  thinkingFontSizeOffsetPx: number,
): number {
  return deriveOffsetFontSizePx(
    fontSizePx,
    thinkingFontSizeOffsetPx,
    OUTPUT_THINKING_FONT_SIZE_MIN_PX,
  );
}

function deriveSourceSerifOpticalSize(fontSizePx: number): number {
  return Number(
    clamp(
      fontSizePx,
      SOURCE_SERIF_4_OUTPUT_OPSZ_MIN,
      SOURCE_SERIF_4_OUTPUT_OPSZ_MAX,
    ).toFixed(2),
  );
}

function getProseVariationStyle(
  appearance: OutputAppearance,
  fontSizePx: number,
): { fontVariationSettings: string; fontOpticalSizing: "auto" | "none" } {
  if (appearance.font === "source-serif-4") {
    return {
      fontVariationSettings: `"opsz" ${deriveSourceSerifOpticalSize(fontSizePx)}`,
      fontOpticalSizing: "none",
    };
  }
  if (appearance.font === "webfont") {
    const cached = getCachedWebFontResult(
      appearance.fontWebFont.source,
      appearance.fontWebFont.italicUrl,
    );
    return buildWebFontVariationStyle(
      appearance.fontWebFont,
      fontSizePx,
      cached?.axes,
    );
  }
  return { fontVariationSettings: "normal", fontOpticalSizing: "auto" };
}

function readStoredWebFont(
  key: string,
  fallback: WebFontConfig = DEFAULT_WEBFONT_CONFIG,
): WebFontConfig {
  const stored = localStorage.getItem(key);
  if (!stored) return { ...fallback };
  try {
    return normalizeWebFontConfig(JSON.parse(stored), fallback);
  } catch {
    return { ...fallback };
  }
}

function writeStoredWebFont(key: string, config: WebFontConfig): void {
  localStorage.setItem(key, JSON.stringify(config));
}

function readStoredNumber(key: string, fallback: number): number {
  const stored = localStorage.getItem(key);
  return stored === null ? fallback : Number(stored);
}

function readStoredVerticalSpacingPercent(fontSizePx: number): number {
  const storedPercent = localStorage.getItem(
    UI_KEYS.outputProseVerticalSpacingPercent,
  );
  if (storedPercent !== null) {
    return normalizeVerticalSpacingPercent(Number(storedPercent));
  }

  const legacyPx = localStorage.getItem(UI_KEYS.outputProseVerticalSpacing);
  if (legacyPx !== null) {
    return normalizeVerticalSpacingPercent(
      (Number(legacyPx) / fontSizePx) * 100,
    );
  }

  return DEFAULT_OUTPUT_VERTICAL_SPACING_PERCENT;
}

function clearStoredOutputAppearance(): void {
  localStorage.removeItem(UI_KEYS.outputProseFont);
  localStorage.removeItem(UI_KEYS.outputProseWebFont);
  localStorage.removeItem(UI_KEYS.outputUiFont);
  localStorage.removeItem(UI_KEYS.outputUiWebFont);
  localStorage.removeItem(UI_KEYS.titleFont);
  localStorage.removeItem(UI_KEYS.titleWebFont);
  localStorage.removeItem(UI_KEYS.userTurnFontSizeOffset);
  localStorage.removeItem(UI_KEYS.tooltipFontSizeOffset);
  localStorage.removeItem(UI_KEYS.outputProseFontSize);
  localStorage.removeItem(UI_KEYS.outputFixedFont);
  localStorage.removeItem(UI_KEYS.outputFixedWebFont);
  localStorage.removeItem(UI_KEYS.outputFixedFontSizeOffset);
  localStorage.removeItem(UI_KEYS.outputProseThinkingFontSizeOffset);
  localStorage.removeItem(UI_KEYS.outputProseMathFontSizeOffset);
  localStorage.removeItem(UI_KEYS.outputProseLineSpacingPercent);
  localStorage.removeItem(UI_KEYS.outputProseVerticalSpacing);
  localStorage.removeItem(UI_KEYS.outputProseVerticalSpacingPercent);
  localStorage.removeItem(UI_KEYS.outputToolPreviewLineCount);
}

function loadOutputAppearance(): OutputAppearance {
  const storedTitleFont = localStorage.getItem(UI_KEYS.titleFont);
  const fontSizePx = normalizeFontSize(
    readStoredNumber(UI_KEYS.outputProseFontSize, DEFAULT_OUTPUT_FONT_SIZE_PX),
  );

  return {
    font: normalizeOutputFont(localStorage.getItem(UI_KEYS.outputProseFont)),
    fontWebFont: readStoredWebFont(UI_KEYS.outputProseWebFont),
    uiFont: normalizeOutputFont(localStorage.getItem(UI_KEYS.outputUiFont)),
    uiWebFont: readStoredWebFont(UI_KEYS.outputUiWebFont),
    titleFont:
      OUTPUT_PROSE_FONTS.find((font) => font === storedTitleFont) ?? null,
    titleWebFont: readStoredWebFont(UI_KEYS.titleWebFont),
    userTurnFontSizeOffsetPx: normalizeUserTurnFontSizeOffset(
      readStoredNumber(
        UI_KEYS.userTurnFontSizeOffset,
        DEFAULT_USER_TURN_FONT_SIZE_OFFSET_PX,
      ),
    ),
    tooltipFontSizeOffsetPx: normalizeTooltipFontSizeOffset(
      readStoredNumber(
        UI_KEYS.tooltipFontSizeOffset,
        DEFAULT_TOOLTIP_FONT_SIZE_OFFSET_PX,
      ),
    ),
    fontSizePx,
    fixedFont: normalizeOutputFixedFont(
      localStorage.getItem(UI_KEYS.outputFixedFont),
    ),
    fixedWebFont: readStoredWebFont(
      UI_KEYS.outputFixedWebFont,
      DEFAULT_FIXED_WEBFONT_CONFIG,
    ),
    fixedFontSizeOffsetPx: normalizeFixedFontSizeOffset(
      readStoredNumber(
        UI_KEYS.outputFixedFontSizeOffset,
        DEFAULT_OUTPUT_FIXED_FONT_SIZE_OFFSET_PX,
      ),
    ),
    thinkingFontSizeOffsetPx: normalizeThinkingFontSizeOffset(
      readStoredNumber(
        UI_KEYS.outputProseThinkingFontSizeOffset,
        DEFAULT_OUTPUT_THINKING_FONT_SIZE_OFFSET_PX,
      ),
    ),
    mathFontSizeOffsetPx: normalizeMathFontSizeOffset(
      readStoredNumber(
        UI_KEYS.outputProseMathFontSizeOffset,
        DEFAULT_OUTPUT_MATH_FONT_SIZE_OFFSET_PX,
      ),
    ),
    lineSpacingPercent: normalizeLineSpacingPercent(
      readStoredNumber(
        UI_KEYS.outputProseLineSpacingPercent,
        DEFAULT_OUTPUT_LINE_SPACING_PERCENT,
      ),
    ),
    verticalSpacingPercent: readStoredVerticalSpacingPercent(fontSizePx),
    toolPreviewLineCount: normalizeToolPreviewLineCount(
      readStoredNumber(
        UI_KEYS.outputToolPreviewLineCount,
        DEFAULT_OUTPUT_TOOL_PREVIEW_LINE_COUNT,
      ),
    ),
  };
}

function announceOutputAppearance(): void {
  window.dispatchEvent(new Event(OUTPUT_APPEARANCE_CHANGE_EVENT));
}

function applyOutputAppearance(appearance: OutputAppearance) {
  const root = document.documentElement;
  const verticalSpacingPx = deriveFontRelativePx(
    appearance.fontSizePx,
    appearance.verticalSpacingPercent,
  );
  const thinkingFontSizePx = deriveThinkingFontSizePx(
    appearance.fontSizePx,
    appearance.thinkingFontSizeOffsetPx,
  );
  if (appearance.font === "webfont") {
    const { source, italicUrl } = appearance.fontWebFont;
    const alreadyLoaded =
      getCachedWebFontResult(source, italicUrl)?.status === "loaded";
    // Browsers do not announce a face that was loaded before it was added.
    void ensureWebFontLoaded(source, italicUrl).then(({ status }) => {
      if (!alreadyLoaded && status === "loaded") announceOutputAppearance();
    });
  }
  if (appearance.uiFont === "webfont") {
    void ensureWebFontLoaded(
      appearance.uiWebFont.source,
      appearance.uiWebFont.italicUrl,
    );
  }
  if (appearance.titleFont === "webfont") {
    void ensureWebFontLoaded(
      appearance.titleWebFont.source,
      appearance.titleWebFont.italicUrl,
    );
  }
  if (appearance.fixedFont === "webfont") {
    void ensureWebFontLoaded(
      appearance.fixedWebFont.source,
      appearance.fixedWebFont.italicUrl,
    );
  }

  root.style.setProperty(
    "--output-prose-font-family",
    resolveProseFontStack(appearance.font, appearance.fontWebFont),
  );
  root.style.setProperty(
    "--font-ui",
    resolveProseFontStack(appearance.uiFont, appearance.uiWebFont),
  );
  const uiVariation =
    appearance.uiFont === "webfont"
      ? buildWebFontVariationStyle(
          appearance.uiWebFont,
          14,
          getCachedWebFontResult(
            appearance.uiWebFont.source,
            appearance.uiWebFont.italicUrl,
          )?.axes,
        )
      : { fontVariationSettings: "normal", fontOpticalSizing: "auto" as const };
  root.style.setProperty(
    "--font-ui-variation-settings",
    uiVariation.fontVariationSettings,
  );
  root.style.setProperty(
    "--font-ui-optical-sizing",
    uiVariation.fontOpticalSizing,
  );

  if (appearance.titleFont) {
    root.style.setProperty(
      "--font-title",
      resolveProseFontStack(appearance.titleFont, appearance.titleWebFont),
    );
    const titleVariation =
      appearance.titleFont === "webfont"
        ? buildWebFontVariationStyle(
            appearance.titleWebFont,
            16,
            getCachedWebFontResult(
              appearance.titleWebFont.source,
              appearance.titleWebFont.italicUrl,
            )?.axes,
          )
        : {
            fontVariationSettings: "normal",
            fontOpticalSizing: "auto" as const,
          };
    root.style.setProperty(
      "--font-title-variation-settings",
      titleVariation.fontVariationSettings,
    );
    root.style.setProperty(
      "--font-title-optical-sizing",
      titleVariation.fontOpticalSizing,
    );
  } else {
    root.style.removeProperty("--font-title");
    root.style.removeProperty("--font-title-variation-settings");
    root.style.removeProperty("--font-title-optical-sizing");
  }
  root.style.setProperty(
    "--user-turn-font-size-offset",
    `${appearance.userTurnFontSizeOffsetPx}px`,
  );
  root.style.setProperty(
    "--tooltip-font-size-offset",
    `${appearance.tooltipFontSizeOffsetPx}px`,
  );
  root.style.setProperty(
    "--output-prose-font-size",
    `${appearance.fontSizePx}px`,
  );
  root.style.setProperty(
    "--font-mono",
    resolveFixedFontStack(appearance.fixedFont, appearance.fixedWebFont),
  );
  root.style.setProperty(
    "--fixed-font-size-offset",
    `${appearance.fixedFontSizeOffsetPx}px`,
  );
  root.style.setProperty(
    "--output-prose-vspace-offset",
    `${verticalSpacingPx}px`,
  );
  root.style.setProperty(
    "--output-prose-line-height-offset",
    `${deriveFontRelativePx(appearance.fontSizePx, appearance.lineSpacingPercent)}px`,
  );
  const proseVariation = getProseVariationStyle(
    appearance,
    appearance.fontSizePx,
  );
  const thinkingVariation = getProseVariationStyle(
    appearance,
    thinkingFontSizePx,
  );
  root.style.setProperty(
    "--output-prose-font-optical-sizing",
    proseVariation.fontOpticalSizing,
  );
  root.style.setProperty(
    "--output-prose-font-variation-settings",
    proseVariation.fontVariationSettings,
  );
  root.style.setProperty(
    "--thinking-prose-font-size",
    `${thinkingFontSizePx}px`,
  );
  root.style.setProperty(
    "--output-math-font-size-offset",
    `${appearance.mathFontSizeOffsetPx}px`,
  );
  root.style.setProperty(
    "--thinking-prose-line-height-offset",
    `${deriveFontRelativePx(thinkingFontSizePx, appearance.lineSpacingPercent)}px`,
  );
  root.style.setProperty(
    "--tool-preview-line-count",
    String(appearance.toolPreviewLineCount),
  );
  root.style.setProperty(
    "--thinking-prose-font-variation-settings",
    thinkingVariation.fontVariationSettings,
  );
  announceOutputAppearance();
}

export function getOutputToolPreviewLineCount(): number {
  return normalizeToolPreviewLineCount(
    readStoredNumber(
      UI_KEYS.outputToolPreviewLineCount,
      DEFAULT_OUTPUT_TOOL_PREVIEW_LINE_COUNT,
    ),
  );
}

export function useOutputToolPreviewLineCount(): number {
  const [lineCount, setLineCount] = useState(getOutputToolPreviewLineCount);

  useEffect(() => {
    const updateLineCount = () => setLineCount(getOutputToolPreviewLineCount());
    updateLineCount();
    window.addEventListener(OUTPUT_APPEARANCE_CHANGE_EVENT, updateLineCount);
    return () =>
      window.removeEventListener(
        OUTPUT_APPEARANCE_CHANGE_EVENT,
        updateLineCount,
      );
  }, []);

  return lineCount;
}

export function useOutputAppearance() {
  const [appearance, setAppearance] =
    useState<OutputAppearance>(loadOutputAppearance);

  useEffect(() => {
    applyOutputAppearance(appearance);
  }, [appearance]);

  const setOutputFont = useCallback((font: OutputProseFont) => {
    const normalized = normalizeOutputFont(font);
    localStorage.setItem(UI_KEYS.outputProseFont, normalized);
    setAppearance((current) => ({ ...current, font: normalized }));
  }, []);

  const setOutputWebFont = useCallback((config: WebFontConfig) => {
    const normalized = normalizeWebFontConfig(config);
    writeStoredWebFont(UI_KEYS.outputProseWebFont, normalized);
    setAppearance((current) => ({ ...current, fontWebFont: normalized }));
  }, []);

  const setOutputUiFont = useCallback((font: OutputProseFont) => {
    const normalized = normalizeOutputFont(font);
    localStorage.setItem(UI_KEYS.outputUiFont, normalized);
    setAppearance((current) => ({ ...current, uiFont: normalized }));
  }, []);

  const setOutputUiWebFont = useCallback((config: WebFontConfig) => {
    const normalized = normalizeWebFontConfig(config);
    writeStoredWebFont(UI_KEYS.outputUiWebFont, normalized);
    setAppearance((current) => ({ ...current, uiWebFont: normalized }));
  }, []);

  const setTitleFont = useCallback((font: OutputProseFont | null) => {
    if (font) localStorage.setItem(UI_KEYS.titleFont, font);
    else localStorage.removeItem(UI_KEYS.titleFont);
    setAppearance((current) => ({ ...current, titleFont: font }));
  }, []);

  const setTitleWebFont = useCallback((config: WebFontConfig) => {
    const normalized = normalizeWebFontConfig(config);
    writeStoredWebFont(UI_KEYS.titleWebFont, normalized);
    setAppearance((current) => ({ ...current, titleWebFont: normalized }));
  }, []);

  const setUserTurnFontSizeOffsetPx = useCallback((offsetPx: number) => {
    const normalized = normalizeUserTurnFontSizeOffset(offsetPx);
    localStorage.setItem(UI_KEYS.userTurnFontSizeOffset, String(normalized));
    setAppearance((current) => ({
      ...current,
      userTurnFontSizeOffsetPx: normalized,
    }));
  }, []);

  const setTooltipFontSizeOffsetPx = useCallback((offsetPx: number) => {
    const normalized = normalizeTooltipFontSizeOffset(offsetPx);
    localStorage.setItem(UI_KEYS.tooltipFontSizeOffset, String(normalized));
    setAppearance((current) => ({
      ...current,
      tooltipFontSizeOffsetPx: normalized,
    }));
  }, []);

  const setOutputFontSizePx = useCallback((fontSizePx: number) => {
    const normalized = normalizeFontSize(fontSizePx);
    localStorage.setItem(UI_KEYS.outputProseFontSize, String(normalized));
    setAppearance((current) => ({ ...current, fontSizePx: normalized }));
  }, []);

  const setOutputFixedFont = useCallback((font: OutputFixedFont) => {
    const normalized = normalizeOutputFixedFont(font);
    localStorage.setItem(UI_KEYS.outputFixedFont, normalized);
    setAppearance((current) => ({ ...current, fixedFont: normalized }));
  }, []);

  const setOutputFixedWebFont = useCallback((config: WebFontConfig) => {
    const normalized = normalizeWebFontConfig(
      config,
      DEFAULT_FIXED_WEBFONT_CONFIG,
    );
    writeStoredWebFont(UI_KEYS.outputFixedWebFont, normalized);
    setAppearance((current) => ({ ...current, fixedWebFont: normalized }));
  }, []);

  const setOutputFixedFontSizeOffsetPx = useCallback((offsetPx: number) => {
    const normalized = normalizeFixedFontSizeOffset(offsetPx);
    localStorage.setItem(UI_KEYS.outputFixedFontSizeOffset, String(normalized));
    setAppearance((current) => ({
      ...current,
      fixedFontSizeOffsetPx: normalized,
    }));
  }, []);

  const setOutputThinkingFontSizeOffsetPx = useCallback((offsetPx: number) => {
    const normalized = normalizeThinkingFontSizeOffset(offsetPx);
    localStorage.setItem(
      UI_KEYS.outputProseThinkingFontSizeOffset,
      String(normalized),
    );
    setAppearance((current) => ({
      ...current,
      thinkingFontSizeOffsetPx: normalized,
    }));
  }, []);

  const setOutputMathFontSizeOffsetPx = useCallback((offsetPx: number) => {
    const normalized = normalizeMathFontSizeOffset(offsetPx);
    localStorage.setItem(
      UI_KEYS.outputProseMathFontSizeOffset,
      String(normalized),
    );
    setAppearance((current) => ({
      ...current,
      mathFontSizeOffsetPx: normalized,
    }));
  }, []);

  const setOutputLineSpacingPercent = useCallback(
    (lineSpacingPercent: number) => {
      const normalized = normalizeLineSpacingPercent(lineSpacingPercent);
      localStorage.setItem(
        UI_KEYS.outputProseLineSpacingPercent,
        String(normalized),
      );
      setAppearance((current) => ({
        ...current,
        lineSpacingPercent: normalized,
      }));
    },
    [],
  );

  const setOutputVerticalSpacingPercent = useCallback(
    (verticalSpacingPercent: number) => {
      const normalized = normalizeVerticalSpacingPercent(
        verticalSpacingPercent,
      );
      localStorage.setItem(
        UI_KEYS.outputProseVerticalSpacingPercent,
        String(normalized),
      );
      setAppearance((current) => ({
        ...current,
        verticalSpacingPercent: normalized,
      }));
    },
    [],
  );

  const setOutputToolPreviewLineCount = useCallback((lineCount: number) => {
    const normalized = normalizeToolPreviewLineCount(lineCount);
    localStorage.setItem(
      UI_KEYS.outputToolPreviewLineCount,
      String(normalized),
    );
    setAppearance((current) => ({
      ...current,
      toolPreviewLineCount: normalized,
    }));
  }, []);

  const restoreOutputAppearance = useCallback(
    (snapshot: OutputAppearanceSnapshot) => {
      localStorage.setItem(UI_KEYS.outputProseFont, snapshot.font);
      writeStoredWebFont(UI_KEYS.outputProseWebFont, snapshot.fontWebFont);
      localStorage.setItem(UI_KEYS.outputUiFont, snapshot.uiFont);
      writeStoredWebFont(UI_KEYS.outputUiWebFont, snapshot.uiWebFont);
      if (snapshot.titleFont) {
        localStorage.setItem(UI_KEYS.titleFont, snapshot.titleFont);
      } else {
        localStorage.removeItem(UI_KEYS.titleFont);
      }
      writeStoredWebFont(UI_KEYS.titleWebFont, snapshot.titleWebFont);
      localStorage.setItem(
        UI_KEYS.userTurnFontSizeOffset,
        String(snapshot.userTurnFontSizeOffsetPx),
      );
      localStorage.setItem(
        UI_KEYS.tooltipFontSizeOffset,
        String(snapshot.tooltipFontSizeOffsetPx),
      );
      localStorage.setItem(
        UI_KEYS.outputProseFontSize,
        String(snapshot.fontSizePx),
      );
      localStorage.setItem(UI_KEYS.outputFixedFont, snapshot.fixedFont);
      writeStoredWebFont(UI_KEYS.outputFixedWebFont, snapshot.fixedWebFont);
      localStorage.setItem(
        UI_KEYS.outputFixedFontSizeOffset,
        String(snapshot.fixedFontSizeOffsetPx),
      );
      localStorage.setItem(
        UI_KEYS.outputProseThinkingFontSizeOffset,
        String(snapshot.thinkingFontSizeOffsetPx),
      );
      localStorage.setItem(
        UI_KEYS.outputProseMathFontSizeOffset,
        String(snapshot.mathFontSizeOffsetPx),
      );
      localStorage.setItem(
        UI_KEYS.outputProseLineSpacingPercent,
        String(snapshot.lineSpacingPercent),
      );
      localStorage.setItem(
        UI_KEYS.outputProseVerticalSpacingPercent,
        String(snapshot.verticalSpacingPercent),
      );
      localStorage.setItem(
        UI_KEYS.outputToolPreviewLineCount,
        String(snapshot.toolPreviewLineCount),
      );
      setAppearance({
        ...snapshot,
        fontWebFont: { ...snapshot.fontWebFont },
        uiWebFont: { ...snapshot.uiWebFont },
        titleWebFont: { ...snapshot.titleWebFont },
        fixedWebFont: { ...snapshot.fixedWebFont },
      });
    },
    [],
  );

  const resetOutputAppearance = useCallback(() => {
    clearStoredOutputAppearance();
    setAppearance({ ...DEFAULT_OUTPUT_APPEARANCE });
  }, []);

  return {
    outputAppearanceSnapshot: appearance,
    outputFont: appearance.font,
    outputWebFont: appearance.fontWebFont,
    outputUiFont: appearance.uiFont,
    outputUiWebFont: appearance.uiWebFont,
    titleFont: appearance.titleFont,
    titleWebFont: appearance.titleWebFont,
    userTurnFontSizeOffsetPx: appearance.userTurnFontSizeOffsetPx,
    tooltipFontSizeOffsetPx: appearance.tooltipFontSizeOffsetPx,
    outputFontSizePx: appearance.fontSizePx,
    outputFixedFont: appearance.fixedFont,
    outputFixedWebFont: appearance.fixedWebFont,
    outputFixedFontSizeOffsetPx: appearance.fixedFontSizeOffsetPx,
    outputThinkingFontSizeOffsetPx: appearance.thinkingFontSizeOffsetPx,
    outputMathFontSizeOffsetPx: appearance.mathFontSizeOffsetPx,
    outputLineSpacingPercent: appearance.lineSpacingPercent,
    outputVerticalSpacingPercent: appearance.verticalSpacingPercent,
    outputToolPreviewLineCount: appearance.toolPreviewLineCount,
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
    restoreOutputAppearance,
    resetOutputAppearance,
  };
}

export function initializeOutputAppearance() {
  applyOutputAppearance(loadOutputAppearance());
}
