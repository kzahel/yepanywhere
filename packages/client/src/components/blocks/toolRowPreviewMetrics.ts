import { useSyncExternalStore } from "react";
import { OUTPUT_APPEARANCE_CHANGE_EVENT } from "../../hooks/useOutputAppearance";
import type { ToolCallItem } from "@yep-anywhere/shared/transcript/items";
export const DEFERRED_PREVIEW_HEIGHT = {
  outputRowChromePx: 12,
  previewBorderPx: 2,
  emptyOutputRowPx: 28,
  minOutputRowPx: 35,
  outputLineHeightPx: 18,
  maxOutputPx: 80,
  minPx: 28,
  maxPx: 94,
  defaultContentWidthPx: 720,
  minCharsPerLine: 24,
  maxCharsPerLine: 160,
  averageCharWidthPx: 7.5,
} as const;

export interface DeferredPreviewTypographyMetrics {
  averageCharWidthPx: number;
  outputLineHeightPx: number;
  outputRowChromePx: number;
}

const DEFAULT_DEFERRED_PREVIEW_TYPOGRAPHY: DeferredPreviewTypographyMetrics = {
  averageCharWidthPx: DEFERRED_PREVIEW_HEIGHT.averageCharWidthPx,
  outputLineHeightPx: DEFERRED_PREVIEW_HEIGHT.outputLineHeightPx,
  outputRowChromePx: DEFERRED_PREVIEW_HEIGHT.outputRowChromePx,
};

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function normalizeTypographyMetrics(
  metrics?: Partial<DeferredPreviewTypographyMetrics>,
): DeferredPreviewTypographyMetrics {
  return {
    averageCharWidthPx: clamp(
      metrics?.averageCharWidthPx ??
        DEFAULT_DEFERRED_PREVIEW_TYPOGRAPHY.averageCharWidthPx,
      4,
      18,
    ),
    outputLineHeightPx: clamp(
      metrics?.outputLineHeightPx ??
        DEFAULT_DEFERRED_PREVIEW_TYPOGRAPHY.outputLineHeightPx,
      12,
      42,
    ),
    outputRowChromePx: clamp(
      metrics?.outputRowChromePx ??
        DEFAULT_DEFERRED_PREVIEW_TYPOGRAPHY.outputRowChromePx,
      4,
      32,
    ),
  };
}

export function estimatePreviewCharsPerLine(
  rowWidthPx?: number | null,
  typography?: DeferredPreviewTypographyMetrics,
): number {
  const contentWidthPx =
    typeof rowWidthPx === "number" && rowWidthPx > 0
      ? Math.max(120, rowWidthPx - 112)
      : DEFERRED_PREVIEW_HEIGHT.defaultContentWidthPx;
  const metrics = normalizeTypographyMetrics(typography);
  return clamp(
    Math.floor(contentWidthPx / metrics.averageCharWidthPx),
    DEFERRED_PREVIEW_HEIGHT.minCharsPerLine,
    DEFERRED_PREVIEW_HEIGHT.maxCharsPerLine,
  );
}

export function estimateWrappedLineCount(
  text: string,
  charsPerLine: number,
): number {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  let count = 0;
  for (const line of lines) {
    count += Math.max(1, Math.ceil(line.length / charsPerLine));
  }
  return count;
}

export function estimateDeferredPreviewHeightPx(params: {
  toolName: string;
  toolInput: unknown;
  result: unknown;
  status: ToolCallItem["status"];
  rowWidthPx?: number | null;
  typography?: Partial<DeferredPreviewTypographyMetrics>;
  /** Output-preview-lines appearance setting; the rendered preview clamps
   * to this many visual lines, so the estimate must share the cap. */
  previewLineCount?: number;
}): number | null {
  if (
    !canDeferRichToolRow(params.status) ||
    !isBashLikeToolName(params.toolName)
  ) {
    return null;
  }

  const output = getBashResultOutputForRichPreview(
    params.result,
    params.status === "error",
  ).trimEnd();
  if (params.result === undefined && !output) {
    return null;
  }

  const typography = normalizeTypographyMetrics(params.typography);
  const charsPerLine = estimatePreviewCharsPerLine(
    params.rowWidthPx,
    typography,
  );
  const previewLines = clamp(Math.round(params.previewLineCount ?? 4), 1, 8);
  const maxOutputPx = previewLines * typography.outputLineHeightPx;
  const outputPx = output
    ? Math.max(
        DEFERRED_PREVIEW_HEIGHT.minOutputRowPx,
        Math.min(
          maxOutputPx,
          estimateWrappedLineCount(output, charsPerLine) *
            typography.outputLineHeightPx,
        ) + typography.outputRowChromePx,
      )
    : params.result
      ? DEFERRED_PREVIEW_HEIGHT.emptyOutputRowPx
      : 0;

  return clamp(
    outputPx + DEFERRED_PREVIEW_HEIGHT.previewBorderPx,
    DEFERRED_PREVIEW_HEIGHT.minPx,
    Math.max(
      DEFERRED_PREVIEW_HEIGHT.maxPx,
      maxOutputPx +
        typography.outputRowChromePx +
        DEFERRED_PREVIEW_HEIGHT.previewBorderPx,
    ),
  );
}

function readDeferredPreviewTypographyMetrics(): DeferredPreviewTypographyMetrics {
  const probe = document.createElement("span");
  probe.style.position = "absolute";
  probe.style.left = "-9999px";
  probe.style.top = "-9999px";
  probe.style.visibility = "hidden";
  probe.style.whiteSpace = "pre";
  probe.style.fontFamily = "var(--output-prose-font-family)";
  probe.style.fontSize = "var(--output-prose-font-size)";
  probe.style.lineHeight = "var(--output-prose-line-height)";
  probe.textContent =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  document.body.appendChild(probe);
  const computed = window.getComputedStyle(probe);
  const rect = probe.getBoundingClientRect();
  const fontSizePx = Number.parseFloat(computed.fontSize);
  const lineHeightPx = Number.parseFloat(computed.lineHeight);
  probe.remove();

  const effectiveFontSizePx = Number.isFinite(fontSizePx)
    ? fontSizePx
    : DEFAULT_DEFERRED_PREVIEW_TYPOGRAPHY.outputLineHeightPx / 1.5;
  const averageCharWidthPx =
    rect.width > 0 && probe.textContent
      ? rect.width / probe.textContent.length
      : effectiveFontSizePx * 0.5;
  const outputLineHeightPx = Number.isFinite(lineHeightPx)
    ? lineHeightPx
    : effectiveFontSizePx * 1.5;
  const outputRowChromePx =
    DEFERRED_PREVIEW_HEIGHT.outputRowChromePx +
    (outputLineHeightPx -
      DEFAULT_DEFERRED_PREVIEW_TYPOGRAPHY.outputLineHeightPx) *
      0.5;

  return normalizeTypographyMetrics({
    averageCharWidthPx,
    outputLineHeightPx,
    outputRowChromePx,
  });
}

/**
 * One measurement shared by every row. Measuring lays out the whole page, so a
 * measurement per mounting row costs the square of the row count.
 */
let sharedMetrics = DEFAULT_DEFERRED_PREVIEW_TYPOGRAPHY;
/** The inputs `sharedMetrics` was measured from; null means measure again. */
let measuredInputs: string | null = null;
let awaitedFonts: Promise<unknown> | null = null;
let stopWatching: (() => void) | null = null;
const subscribers = new Set<() => void>();

/** What can change the metrics, readable without laying out the page. */
function readTypographyInputs(): string {
  return [
    window.devicePixelRatio,
    document.fonts?.size,
    document.documentElement.style.cssText,
  ].join("|");
}

/** Returns whether the metrics changed. */
function measureSharedMetrics(): boolean {
  const next = readDeferredPreviewTypographyMetrics();
  measuredInputs = readTypographyInputs();
  remeasureWhenFontsLoad();
  if (
    next.averageCharWidthPx === sharedMetrics.averageCharWidthPx &&
    next.outputLineHeightPx === sharedMetrics.outputLineHeightPx &&
    next.outputRowChromePx === sharedMetrics.outputRowChromePx
  ) {
    return false;
  }
  sharedMetrics = next;
  return true;
}

function refreshSharedMetrics(): void {
  if (!measureSharedMetrics()) return;
  for (const notify of [...subscribers]) notify();
}

/**
 * The probe itself requests the stylesheet font it needs, and measures the
 * fallback until that arrives. WebKit does not dispatch `loadingdone`, so this
 * waits for `ready`, which is a new promise for each round of loading.
 */
function remeasureWhenFontsLoad(): void {
  const fonts = document.fonts;
  if (fonts?.status !== "loading" || fonts.ready === awaitedFonts) return;
  const ready = fonts.ready;
  awaitedFonts = ready;
  void ready.then(() => {
    if (awaitedFonts !== ready) return;
    if (subscribers.size > 0) refreshSharedMetrics();
    else measuredInputs = null;
  });
}

/**
 * No stylesheet varies `--output-prose-*` or what it derives from by viewport
 * size, so resizing is not watched. Page zoom and moving to another display
 * change the pixel ratio, by which some platforms round glyph widths.
 */
function watchTypographyInputs(): () => void {
  let pixelRatio: MediaQueryList | undefined;
  const watchPixelRatio = () => {
    pixelRatio?.removeEventListener("change", onPixelRatioChange);
    pixelRatio = window.matchMedia?.(
      `(resolution: ${window.devicePixelRatio}dppx)`,
    );
    pixelRatio?.addEventListener("change", onPixelRatioChange);
  };
  const onPixelRatioChange = () => {
    watchPixelRatio();
    refreshSharedMetrics();
  };

  watchPixelRatio();
  window.addEventListener(OUTPUT_APPEARANCE_CHANGE_EVENT, refreshSharedMetrics);
  return () => {
    pixelRatio?.removeEventListener("change", onPixelRatioChange);
    window.removeEventListener(
      OUTPUT_APPEARANCE_CHANGE_EVENT,
      refreshSharedMetrics,
    );
  };
}

function subscribeToSharedMetrics(notify: () => void): () => void {
  subscribers.add(notify);
  if (!stopWatching) {
    stopWatching = watchTypographyInputs();
    // Nothing was watched between the first render and this subscription.
    if (measuredInputs !== readTypographyInputs()) refreshSharedMetrics();
  }
  return () => {
    subscribers.delete(notify);
    if (subscribers.size > 0) return;
    stopWatching?.();
    stopWatching = null;
    measuredInputs = null;
  };
}

function getSharedMetrics(): DeferredPreviewTypographyMetrics {
  if (typeof document === "undefined") {
    return DEFAULT_DEFERRED_PREVIEW_TYPOGRAPHY;
  }
  if (measuredInputs === null) measureSharedMetrics();
  return sharedMetrics;
}

export function useDeferredPreviewTypographyMetrics(): DeferredPreviewTypographyMetrics {
  return useSyncExternalStore(
    subscribeToSharedMetrics,
    getSharedMetrics,
    () => DEFAULT_DEFERRED_PREVIEW_TYPOGRAPHY,
  );
}

export function isBashLikeToolName(toolName: string): boolean {
  const normalized = toolName.toLowerCase();
  return (
    normalized === "bash" ||
    normalized === "exec_command" ||
    normalized === "shell_command"
  );
}

export function canDeferRichToolRow(
  status: ToolCallItem["status"],
  deferRichContent = true,
): boolean {
  return deferRichContent && (status === "complete" || status === "error");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function getBashResultOutputForRichPreview(
  result: unknown,
  bareExitCodeIsEnvelope = false,
): string {
  if (typeof result === "string") {
    const parsed = parseShellToolOutput(result, { bareExitCodeIsEnvelope });
    return parsed.hasEnvelope ? parsed.output : result;
  }

  if (!isRecord(result)) {
    return "";
  }

  const stdout = typeof result.stdout === "string" ? result.stdout : "";
  const stderr = typeof result.stderr === "string" ? result.stderr : "";
  if (stdout || stderr) {
    return [stdout, stderr].filter(Boolean).join("\n");
  }

  if (typeof result.content === "string") {
    const parsed = parseShellToolOutput(result.content, {
      bareExitCodeIsEnvelope,
    });
    return parsed.hasEnvelope ? parsed.output : result.content;
  }

  return "";
}

import { parseShellToolOutput } from "@yep-anywhere/shared/transcript/shellToolOutput";

export function getHiddenCommandCount({
  hiddenChars,
  hiddenLines,
}: {
  hiddenChars: number;
  hiddenLines: number;
}): number | null {
  return hiddenLines || hiddenChars || null;
}
