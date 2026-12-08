import { useEffect, useId, useRef, useState } from "react";
import { Badge } from "../../components/ui/Badge";
import { Button, IconButton } from "../../components/ui/Button";
import { TextInput } from "../../components/ui/Field";
import { Popover } from "../../components/ui/Popover";
import { SegmentedControl } from "../../components/ui/SegmentedControl";
import {
  OUTPUT_FIXED_FONTS,
  OUTPUT_PROSE_FONTS,
  type OutputFixedFont,
  type OutputProseFont,
  type WebFontConfig,
} from "../../hooks/useOutputAppearance";
import { useI18n } from "../../i18n";
import {
  getOutputFixedFontLabel,
  getOutputProseFontLabel,
} from "../../i18n-settings";
import {
  DEFAULT_FIXED_WEBFONT_CONFIG,
  DEFAULT_WEBFONT_CONFIG,
  ensureWebFontLoaded,
  getCachedWebFontResult,
  parseWebFontSource,
  WEBFONT_OPSZ_OFFSET_MAX,
  WEBFONT_OPSZ_OFFSET_MIN,
  WEBFONT_OPSZ_OFFSET_STEP,
  WEBFONT_WDTH_DEFAULT_MAX,
  WEBFONT_WDTH_DEFAULT_MIN,
  WEBFONT_WDTH_STEP,
  type WebFontAxisCapabilities,
  type WebFontLoadStatus,
} from "../../lib/webFontLoader";
import {
  FIXED_FONT_CLASSES,
  OUTPUT_FONT_CLASSES,
} from "./appearanceFontClasses";
import pickerStyles from "./AppearanceFontPicker.module.css";
import styles from "./AppearanceSettings.module.css";

const EMPTY_AXES: WebFontAxisCapabilities = { opsz: null, wdth: null };

interface WebFontPreset {
  label: string;
  source: string;
  family: string;
}

const PROSE_WEBFONT_PRESETS: readonly WebFontPreset[] = [
  {
    label: "Roboto Condensed",
    source: "Roboto Condensed",
    family: "Roboto Condensed",
  },
  {
    label: "Roboto Flex (var)",
    source: "Roboto Flex",
    family: "Roboto Flex",
  },
];

const FIXED_WEBFONT_PRESETS: readonly WebFontPreset[] = [
  {
    label: "Roboto Mono",
    source: "Roboto Mono",
    family: "Roboto Mono",
  },
  {
    label: "JetBrains Mono",
    source: "JetBrains Mono",
    family: "JetBrains Mono",
  },
];

type AppearanceFontPickerProps<T extends OutputProseFont | OutputFixedFont> = {
  label: string;
  kind?: "prose" | "fixed";
  value: T | null;
  onChange: (font: T) => void;
  onClear?: () => void;
  webFont?: WebFontConfig;
  onWebFontChange?: (config: WebFontConfig) => void;
};

export function AppearanceFontPicker<
  T extends OutputProseFont | OutputFixedFont = OutputProseFont,
>({
  label,
  kind = "prose",
  value,
  onChange,
  onClear,
  webFont,
  onWebFontChange,
}: AppearanceFontPickerProps<T>) {
  const { t } = useI18n();
  const urlInputId = useId();
  const italicInputId = useId();
  const opszInputId = useId();
  const wdthInputId = useId();

  const resolvedWebFont =
    webFont ??
    (kind === "fixed" ? DEFAULT_FIXED_WEBFONT_CONFIG : DEFAULT_WEBFONT_CONFIG);

  const anchorRef = useRef<HTMLDivElement | null>(null);
  const urlInputRef = useRef<HTMLInputElement | null>(null);

  const [popoverOpen, setPopoverOpen] = useState(false);
  const [urlDraft, setUrlDraft] = useState(resolvedWebFont.family);
  const [urlFocused, setUrlFocused] = useState(false);
  const [italicDraft, setItalicDraft] = useState(
    resolvedWebFont.italicUrl ?? "",
  );
  useEffect(() => {
    setItalicDraft(resolvedWebFont.italicUrl ?? "");
  }, [resolvedWebFont.italicUrl]);
  const commitItalic = (input = italicDraft) => {
    const italicUrl = input.trim();
    setItalicDraft(italicUrl);
    if (italicUrl !== (resolvedWebFont.italicUrl ?? "")) {
      onWebFontChange?.({
        ...resolvedWebFont,
        italicUrl: italicUrl || undefined,
      });
    }
  };
  const [opszDraft, setOpszDraft] = useState(
    resolvedWebFont.opszOffset === null
      ? ""
      : String(resolvedWebFont.opszOffset),
  );
  const [wdthDraft, setWdthDraft] = useState(
    resolvedWebFont.wdth === null ? "" : String(resolvedWebFont.wdth),
  );

  const cached = getCachedWebFontResult(
    resolvedWebFont.source,
    resolvedWebFont.italicUrl,
  );
  const [loadStatus, setLoadStatus] = useState<WebFontLoadStatus>(
    cached?.status ?? "idle",
  );
  const [loadError, setLoadError] = useState<string | undefined>(cached?.error);
  const [axes, setAxes] = useState<WebFontAxisCapabilities>(
    cached?.axes ?? EMPTY_AXES,
  );

  useEffect(() => {
    if (!urlFocused) {
      setUrlDraft(resolvedWebFont.family);
    }
  }, [resolvedWebFont.family, urlFocused]);

  useEffect(() => {
    setOpszDraft(
      resolvedWebFont.opszOffset === null
        ? ""
        : String(resolvedWebFont.opszOffset),
    );
  }, [resolvedWebFont.opszOffset]);

  useEffect(() => {
    setWdthDraft(
      resolvedWebFont.wdth === null ? "" : String(resolvedWebFont.wdth),
    );
  }, [resolvedWebFont.wdth]);

  useEffect(() => {
    if (value !== "webfont" && !popoverOpen) return;
    let cancelled = false;
    const hit = getCachedWebFontResult(
      resolvedWebFont.source,
      resolvedWebFont.italicUrl,
    );
    if (hit) {
      setLoadStatus(hit.status);
      setLoadError(hit.error);
      setAxes(hit.axes);
      return;
    }
    setLoadStatus("loading");
    setLoadError(undefined);
    void ensureWebFontLoaded(
      resolvedWebFont.source,
      resolvedWebFont.italicUrl,
    ).then((result) => {
      if (cancelled) return;
      setLoadStatus(result.status);
      setLoadError(result.error);
      setAxes(result.axes);
    });
    return () => {
      cancelled = true;
    };
  }, [value, popoverOpen, resolvedWebFont.source, resolvedWebFont.italicUrl]);

  useEffect(() => {
    if (value !== "webfont" && popoverOpen) {
      setPopoverOpen(false);
    }
  }, [value, popoverOpen]);

  const commitUrl = (raw: string) => {
    const parsed = parseWebFontSource(raw);
    onWebFontChange?.({
      ...resolvedWebFont,
      source: parsed.source,
      family: parsed.family,
      opszOffset: null,
      wdth: null,
    });
    setUrlDraft(parsed.family);
  };

  const handleSelectFont = (font: T) => {
    onChange(font);
    if (font === "webfont") {
      setPopoverOpen(true);
    } else {
      setPopoverOpen(false);
    }
  };

  const handleSelectSame = () => {
    if (value === "webfont") {
      setPopoverOpen((open) => !open);
      return;
    }
    onClear?.();
  };

  const handleClear = () => {
    setPopoverOpen(false);
    onClear?.();
  };

  const opszUnsetSliderValue =
    WEBFONT_OPSZ_OFFSET_MIN - WEBFONT_OPSZ_OFFSET_STEP;
  const opszSliderValue =
    resolvedWebFont.opszOffset === null
      ? opszUnsetSliderValue
      : resolvedWebFont.opszOffset;

  const wdthMin = axes.wdth?.min ?? WEBFONT_WDTH_DEFAULT_MIN;
  const wdthMax = axes.wdth?.max ?? WEBFONT_WDTH_DEFAULT_MAX;
  const wdthUnsetSliderValue = wdthMin - WEBFONT_WDTH_STEP;
  const wdthSliderValue =
    resolvedWebFont.wdth === null ? wdthUnsetSliderValue : resolvedWebFont.wdth;

  const hasVariableAxes = Boolean(axes.opsz || axes.wdth);
  const presets =
    kind === "fixed" ? FIXED_WEBFONT_PRESETS : PROSE_WEBFONT_PRESETS;
  const webFontCaret = popoverOpen && value === "webfont" ? " ▴" : " ▾";

  const options =
    kind === "fixed"
      ? OUTPUT_FIXED_FONTS.map((font) => ({
          value: font as T,
          label: `${getOutputFixedFontLabel(font, (key) => t(key as never))}${font === "webfont" ? webFontCaret : ""}`,
          className: FIXED_FONT_CLASSES[font],
        }))
      : OUTPUT_PROSE_FONTS.map((font) => ({
          value: font as T,
          label: `${getOutputProseFontLabel(font, (key) => t(key as never))}${font === "webfont" ? webFontCaret : ""}`,
          className: OUTPUT_FONT_CLASSES[font],
        }));

  return (
    <div className={styles.control}>
      <span className={pickerStyles.labelRow}>
        <span className={styles.label}>{label}</span>
        {onClear && value !== null && (
          <IconButton
            className={pickerStyles.clearButton}
            variant="ghost"
            size="dense"
            label={t("appearanceTitleFontClearLabel")}
            onClick={handleClear}
          >
            ×
          </IconButton>
        )}
      </span>
      <div className={pickerStyles.pickerRow} ref={anchorRef}>
        <SegmentedControl
          className={styles.outputFontSelector}
          aria-label={label}
          options={options}
          value={value}
          onChange={handleSelectFont}
          onClear={
            onClear || value === "webfont" ? handleSelectSame : undefined
          }
        />
      </div>

      <Popover
        open={popoverOpen && value === "webfont"}
        onClose={() => {
          commitItalic();
          setPopoverOpen(false);
        }}
        anchorRef={anchorRef}
        placement="bottom-start"
        surface="card"
        role="dialog"
        aria-label={t("appearanceWebFontUrlLabel")}
        onBlur={(event) => {
          if (
            !event.currentTarget.contains(event.relatedTarget as Node | null) &&
            !anchorRef.current?.contains(event.relatedTarget as Node | null)
          ) {
            setPopoverOpen(false);
          }
        }}
      >
        <div className={pickerStyles.popoverBody}>
          <div className={pickerStyles.popoverHeader}>
            <span className={pickerStyles.popoverTitle}>
              {t("outputProseFontWebfont")} · {resolvedWebFont.family}
            </span>
            {onClear && (
              <Button variant="ghost" size="small" onClick={handleClear}>
                {t("appearanceTitleFontClearLabel")}
              </Button>
            )}
          </div>

          <div className={pickerStyles.fieldGroup}>
            <div className={pickerStyles.fieldHeader}>
              <label className={pickerStyles.fieldLabel} htmlFor={urlInputId}>
                {t("appearanceWebFontUrlLabel")}
              </label>
            </div>
            <TextInput
              ref={urlInputRef}
              id={urlInputId}
              size="small"
              spellCheck={false}
              autoComplete="off"
              autoCorrect="off"
              value={urlDraft}
              placeholder={t("appearanceWebFontUrlPlaceholder")}
              onFocus={() => setUrlFocused(true)}
              onChange={(event) => setUrlDraft(event.target.value)}
              onCopy={(event) => {
                const input = event.currentTarget;
                if (
                  input.value !== resolvedWebFont.family ||
                  input.selectionStart !== 0 ||
                  input.selectionEnd !== input.value.length
                )
                  return;
                const url =
                  cached?.sourceUrl ??
                  parseWebFontSource(resolvedWebFont.source).fetchUrls[0];
                if (url) {
                  event.clipboardData.setData("text/plain", url);
                  event.preventDefault();
                }
              }}
              onBlur={() => {
                setUrlFocused(false);
                if (urlDraft.trim() !== resolvedWebFont.family) {
                  commitUrl(urlDraft);
                }
              }}
              onPaste={(event) => {
                const pasted = event.clipboardData.getData("text");
                if (pasted.trim()) {
                  event.preventDefault();
                  commitUrl(pasted);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (urlDraft.trim() !== resolvedWebFont.family)
                    commitUrl(urlDraft);
                }
              }}
            />
            <div className={pickerStyles.statusRow}>
              {loadStatus === "loading" || loadStatus === "idle" ? (
                <span className={pickerStyles.statusText}>
                  {t("appearanceWebFontLoading")}
                </span>
              ) : loadStatus === "error" && loadError ? (
                <span className={pickerStyles.statusError}>{loadError}</span>
              ) : (
                <span className={pickerStyles.statusActive}>
                  {t("appearanceWebFontActivePrefix")} {resolvedWebFont.family}
                </span>
              )}
              {cached?.traits && (
                <span className={pickerStyles.presetChips}>
                  {cached.traits.variable && (
                    <Badge shape="count" size="small">
                      var
                    </Badge>
                  )}
                  <Badge shape="count" size="small">
                    {t(
                      cached.traits.italic
                        ? "fontTraitItalic"
                        : "fontTraitNoItalic",
                    )}
                  </Badge>
                  <Badge shape="count" size="small">
                    {t(
                      cached.traits.bold ? "fontTraitBold" : "fontTraitNoBold",
                    )}
                  </Badge>
                  {cached.traits.oblique && (
                    <Badge shape="count" size="small">
                      {t("fontTraitOblique")}
                    </Badge>
                  )}
                </span>
              )}
            </div>
          </div>

          <div className={pickerStyles.presetChips}>
            {presets.map((preset) => (
              <Button
                key={preset.source}
                variant="outline"
                size="dense"
                aria-pressed={resolvedWebFont.family === preset.family}
                onClick={() => commitUrl(preset.source)}
              >
                {preset.label}
              </Button>
            ))}
          </div>

          <div className={pickerStyles.fieldGroup}>
            <label className={pickerStyles.fieldLabel} htmlFor={italicInputId}>
              {t("appearanceWebFontItalicUrl")}
            </label>
            <TextInput
              id={italicInputId}
              size="small"
              inputMode="url"
              autoComplete="off"
              spellCheck={false}
              placeholder="https://…/italic.woff2"
              value={italicDraft}
              onChange={(event) => setItalicDraft(event.target.value)}
              onBlur={() => commitItalic()}
              onPaste={(event) => {
                const pasted = event.clipboardData.getData("text").trim();
                if (/^https?:\/\//i.test(pasted)) {
                  event.preventDefault();
                  commitItalic(pasted);
                }
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  commitItalic();
                }
              }}
            />
            {cached?.italicError && (
              <span role="status" className={pickerStyles.statusError}>
                {cached.italicError}
              </span>
            )}
          </div>

          {hasVariableAxes ? (
            <div className={pickerStyles.axesSection}>
              {axes.opsz && (
                <div className={pickerStyles.axisRow}>
                  <div className={pickerStyles.fieldHeader}>
                    <label
                      className={pickerStyles.fieldLabel}
                      htmlFor={opszInputId}
                    >
                      {t("appearanceWebFontOpszOffsetLabel")}
                    </label>
                    <span className={pickerStyles.axisValue}>
                      {resolvedWebFont.opszOffset === null
                        ? t("appearanceWebFontAxisDefault")
                        : `${resolvedWebFont.opszOffset >= 0 ? "+" : ""}${resolvedWebFont.opszOffset}`}
                    </span>
                  </div>
                  <div className={pickerStyles.axisControls}>
                    <input
                      className={pickerStyles.axisRange}
                      type="range"
                      min={opszUnsetSliderValue}
                      max={WEBFONT_OPSZ_OFFSET_MAX}
                      step={WEBFONT_OPSZ_OFFSET_STEP}
                      value={opszSliderValue}
                      aria-label={t("appearanceWebFontOpszOffsetLabel")}
                      onChange={(event) => {
                        const raw = Number(event.target.value);
                        const next = raw <= opszUnsetSliderValue ? null : raw;
                        onWebFontChange?.({
                          ...resolvedWebFont,
                          opszOffset: next,
                        });
                      }}
                    />
                    <TextInput
                      id={opszInputId}
                      size="small"
                      inputMode="numeric"
                      value={opszDraft}
                      placeholder={t("appearanceWebFontAxisPlaceholder")}
                      aria-label={t("appearanceWebFontOpszOffsetLabel")}
                      onChange={(event) => {
                        const raw = event.target.value;
                        setOpszDraft(raw);
                        const trimmed = raw.trim();
                        if (trimmed === "") {
                          onWebFontChange?.({
                            ...resolvedWebFont,
                            opszOffset: null,
                          });
                          return;
                        }
                        const parsed = Number(trimmed);
                        if (Number.isFinite(parsed)) {
                          onWebFontChange?.({
                            ...resolvedWebFont,
                            opszOffset: Math.max(
                              WEBFONT_OPSZ_OFFSET_MIN,
                              Math.min(
                                WEBFONT_OPSZ_OFFSET_MAX,
                                Math.round(parsed),
                              ),
                            ),
                          });
                        }
                      }}
                    />
                  </div>
                </div>
              )}

              {axes.wdth && (
                <div className={pickerStyles.axisRow}>
                  <div className={pickerStyles.fieldHeader}>
                    <label
                      className={pickerStyles.fieldLabel}
                      htmlFor={wdthInputId}
                    >
                      {t("appearanceWebFontWdthLabel")}
                    </label>
                    <span className={pickerStyles.axisValue}>
                      {resolvedWebFont.wdth === null
                        ? t("appearanceWebFontAxisDefault")
                        : String(resolvedWebFont.wdth)}
                    </span>
                  </div>
                  <div className={pickerStyles.axisControls}>
                    <input
                      className={pickerStyles.axisRange}
                      type="range"
                      min={wdthUnsetSliderValue}
                      max={wdthMax}
                      step={WEBFONT_WDTH_STEP}
                      value={wdthSliderValue}
                      aria-label={t("appearanceWebFontWdthLabel")}
                      onChange={(event) => {
                        const raw = Number(event.target.value);
                        const next = raw <= wdthUnsetSliderValue ? null : raw;
                        onWebFontChange?.({ ...resolvedWebFont, wdth: next });
                      }}
                    />
                    <TextInput
                      id={wdthInputId}
                      size="small"
                      inputMode="numeric"
                      value={wdthDraft}
                      placeholder={t("appearanceWebFontAxisPlaceholder")}
                      aria-label={t("appearanceWebFontWdthLabel")}
                      onChange={(event) => {
                        const raw = event.target.value;
                        setWdthDraft(raw);
                        const trimmed = raw.trim();
                        if (trimmed === "") {
                          onWebFontChange?.({ ...resolvedWebFont, wdth: null });
                          return;
                        }
                        const parsed = Number(trimmed);
                        if (Number.isFinite(parsed)) {
                          onWebFontChange?.({
                            ...resolvedWebFont,
                            wdth: Math.max(
                              wdthMin,
                              Math.min(wdthMax, Math.round(parsed)),
                            ),
                          });
                        }
                      }}
                    />
                  </div>
                </div>
              )}
            </div>
          ) : loadStatus === "loaded" ? (
            <div className={pickerStyles.staticNote}>
              {t("appearanceWebFontStaticNote")}
            </div>
          ) : null}
        </div>
      </Popover>
    </div>
  );
}
