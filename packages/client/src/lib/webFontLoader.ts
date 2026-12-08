export interface WebFontAxisRange {
  min: number;
  max: number;
}

export interface WebFontAxisCapabilities {
  opsz: WebFontAxisRange | null;
  wdth: WebFontAxisRange | null;
}

export interface WebFontConfig {
  /** User-entered or prepopulated URL or Google Fonts family name. */
  source: string;
  /** Optional companion registered for italic text in this choice only. */
  italicUrl?: string;
  /** Display / CSS family name derived from source. */
  family: string;
  /** Optional optical size offset in px; null = omitted (browser/font default). */
  opszOffset: number | null;
  /** Optional width axis value (wdth); null = omitted (font default). */
  wdth: number | null;
}

export type WebFontLoadStatus = "idle" | "loading" | "loaded" | "error";

export interface WebFontLoadResult {
  status: WebFontLoadStatus;
  family: string;
  sourceUrl?: string;
  axes: WebFontAxisCapabilities;
  traits?: {
    variable: boolean;
    italic: boolean;
    bold: boolean;
    oblique: boolean;
  };
  italicError?: string;
  error?: string;
}

export const WEBFONT_OPSZ_OFFSET_MIN = -12;
export const WEBFONT_OPSZ_OFFSET_MAX = 24;
export const WEBFONT_OPSZ_OFFSET_STEP = 1;

export const WEBFONT_WDTH_DEFAULT_MIN = 25;
export const WEBFONT_WDTH_DEFAULT_MAX = 150;
export const WEBFONT_WDTH_STEP = 1;

export const DEFAULT_WEBFONT_SOURCE = "Roboto Condensed";

export const DEFAULT_WEBFONT_CONFIG: WebFontConfig = {
  source: DEFAULT_WEBFONT_SOURCE,
  family: "Roboto Condensed",
  opszOffset: null,
  wdth: null,
};

export const DEFAULT_FIXED_WEBFONT_SOURCE = "Roboto Mono";

export const DEFAULT_FIXED_WEBFONT_CONFIG: WebFontConfig = {
  source: DEFAULT_FIXED_WEBFONT_SOURCE,
  family: "Roboto Mono",
  opszOffset: null,
  wdth: null,
};

const EMPTY_AXES: WebFontAxisCapabilities = { opsz: null, wdth: null };

interface ParsedWebFontSource {
  source: string;
  family: string;
  kind: "google-css" | "direct-font";
  fetchUrls: string[];
  urlAxisHints: WebFontAxisCapabilities;
}

const KNOWN_GOOGLE_FAMILY_URLS: Record<string, string> = {
  "roboto condensed":
    "https://fonts.googleapis.com/css2?family=Roboto+Condensed:ital,wght@0,300..800;1,300..800&display=swap",
  "roboto flex":
    "https://fonts.googleapis.com/css2?family=Roboto+Flex:opsz,wdth,wght@8..144,25..151,100..1000&display=swap",
  "barlow semi condensed":
    "https://fonts.googleapis.com/css2?family=Barlow+Semi+Condensed:wght@400;500;600;700&display=swap",
  "archivo narrow":
    "https://fonts.googleapis.com/css2?family=Archivo+Narrow:wght@400..700&display=swap",
  "roboto mono":
    "https://fonts.googleapis.com/css2?family=Roboto+Mono:ital,wght@0,300..700;1,300..700&display=swap",
  "jetbrains mono":
    "https://fonts.googleapis.com/css2?family=JetBrains+Mono:ital,wght@0,300..700;1,300..700&display=swap",
};

function sanitizeFamilyName(name: string): string {
  const cleaned = name.replace(/["\\;\r\n{}]/g, "").trim();
  return cleaned || DEFAULT_WEBFONT_CONFIG.family;
}

function isAllowedFontUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol === "https:") return true;
    if (
      parsed.protocol === "http:" &&
      (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1")
    ) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function parseGoogleCssAxisHints(url: string): WebFontAxisCapabilities {
  const result: WebFontAxisCapabilities = { opsz: null, wdth: null };
  try {
    const parsed = new URL(url);
    const familyParam = parsed.searchParams.get("family");
    if (!familyParam) return result;
    const colonIdx = familyParam.indexOf(":");
    if (colonIdx === -1) return result;
    const axisPart = familyParam.slice(colonIdx + 1);
    const atIdx = axisPart.indexOf("@");
    if (atIdx === -1) return result;
    const tags = axisPart.slice(0, atIdx).split(",");
    const tuples = axisPart.slice(atIdx + 1).split(";");
    const firstValues = (tuples[0] ?? "").split(",");
    for (let i = 0; i < tags.length; i++) {
      const tag = tags[i]?.trim();
      const val = firstValues[i]?.trim() ?? "";
      if (tag !== "opsz" && tag !== "wdth") continue;
      const rangeMatch = val.match(/^(-?\d+(?:\.\d+)?)\.\.(-?\d+(?:\.\d+)?)$/);
      if (rangeMatch) {
        const min = Number(rangeMatch[1]);
        const max = Number(rangeMatch[2]);
        if (Number.isFinite(min) && Number.isFinite(max) && max > min) {
          result[tag] = { min, max };
        }
      } else if (tag === "opsz") {
        result.opsz = { min: 8, max: 144 };
      } else if (tag === "wdth") {
        result.wdth = {
          min: WEBFONT_WDTH_DEFAULT_MIN,
          max: WEBFONT_WDTH_DEFAULT_MAX,
        };
      }
    }
  } catch {
    // Ignore malformed URLs
  }
  return result;
}

function deriveDirectFontFamilyName(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/").filter(Boolean);
    // Google static font URLs look like /s/<slug>/v<N>/<hash>.woff2
    const sIdx = segments.indexOf("s");
    if (sIdx !== -1 && segments[sIdx + 1]) {
      const slug = segments[sIdx + 1] ?? "";
      if (slug === "youtubemarquee" || slug === "youtubemarqueebeta") {
        return "YouTube Marquee";
      }
      if (slug === "robotoflex") return "Roboto Flex";
      if (slug === "robotocondensed") return "Roboto Condensed";
      return sanitizeFamilyName(
        slug.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
      );
    }
    const last = segments[segments.length - 1] ?? "";
    const base = last.replace(/\.(woff2?|ttf|otf)$/i, "");
    if (base) {
      return sanitizeFamilyName(base.replace(/[-_]+/g, " "));
    }
  } catch {
    // Fall through
  }
  return "Custom WebFont";
}

export function parseWebFontSource(raw: string): ParsedWebFontSource {
  const trimmed = raw.trim();
  if (!trimmed) {
    return parseWebFontSource(DEFAULT_WEBFONT_SOURCE);
  }

  if (/^https?:\/\//i.test(trimmed)) {
    const lower = trimmed.toLowerCase();
    if (
      lower.includes("fonts.googleapis.com/css") ||
      lower.endsWith(".css") ||
      lower.includes(".css?")
    ) {
      let family = "Custom WebFont";
      try {
        const parsed = new URL(trimmed);
        const famParam = parsed.searchParams.get("family");
        if (famParam) {
          const namePart = famParam.split(":")[0] ?? famParam;
          family = sanitizeFamilyName(namePart.replace(/\+/g, " "));
        }
      } catch {
        // Keep fallback
      }
      return {
        source: trimmed,
        family,
        kind: "google-css",
        fetchUrls: isAllowedFontUrl(trimmed) ? [trimmed] : [],
        urlAxisHints: parseGoogleCssAxisHints(trimmed),
      };
    }

    return {
      source: trimmed,
      family: deriveDirectFontFamilyName(trimmed),
      kind: "direct-font",
      fetchUrls: isAllowedFontUrl(trimmed) ? [trimmed] : [],
      urlAxisHints: { opsz: null, wdth: null },
    };
  }

  const family = sanitizeFamilyName(trimmed);
  const known = KNOWN_GOOGLE_FAMILY_URLS[family.toLowerCase()];
  if (known) {
    return {
      source: family,
      family,
      kind: "google-css",
      fetchUrls: [known],
      urlAxisHints: parseGoogleCssAxisHints(known),
    };
  }

  const encoded = encodeURIComponent(family).replace(/%20/g, "+");
  return {
    source: family,
    family,
    kind: "google-css",
    fetchUrls: [
      `https://fonts.googleapis.com/css2?family=${encoded}:wght@300..800&display=swap`,
      `https://fonts.googleapis.com/css2?family=${encoded}&display=swap`,
    ],
    urlAxisHints: { opsz: null, wdth: null },
  };
}

export function normalizeWebFontConfig(
  raw: unknown,
  fallback: WebFontConfig = DEFAULT_WEBFONT_CONFIG,
): WebFontConfig {
  if (!raw || typeof raw !== "object") {
    return { ...fallback };
  }
  const obj = raw as Record<string, unknown>;
  const source =
    typeof obj.source === "string" && obj.source.trim()
      ? obj.source.trim()
      : fallback.source;
  const parsed = parseWebFontSource(source);
  const opszOffset =
    typeof obj.opszOffset === "number" && Number.isFinite(obj.opszOffset)
      ? Math.max(
          WEBFONT_OPSZ_OFFSET_MIN,
          Math.min(WEBFONT_OPSZ_OFFSET_MAX, Math.round(obj.opszOffset)),
        )
      : null;
  const wdth =
    typeof obj.wdth === "number" && Number.isFinite(obj.wdth)
      ? Math.max(WEBFONT_WDTH_DEFAULT_MIN, Math.min(151, Math.round(obj.wdth)))
      : null;
  return {
    source: parsed.source,
    ...(typeof obj.italicUrl === "string" && obj.italicUrl.trim()
      ? { italicUrl: obj.italicUrl.trim() }
      : {}),
    family: parsed.family,
    opszOffset,
    wdth,
  };
}

export function getWebFontStack(
  config: WebFontConfig,
  fallbackStack = "var(--font-sans)",
): string {
  const family = registeredFamily(config.source, config.italicUrl);
  return `"${family}", ${fallbackStack}`;
}

export function buildWebFontVariationStyle(
  config: WebFontConfig,
  baseFontSizePx: number,
  axes?: WebFontAxisCapabilities,
): { fontVariationSettings: string; fontOpticalSizing: "auto" | "none" } {
  const parts: string[] = [];
  let fontOpticalSizing: "auto" | "none" = "auto";

  if (config.opszOffset !== null) {
    const min = axes?.opsz?.min ?? 8;
    const max = axes?.opsz?.max ?? 144;
    const effective = Math.max(
      min,
      Math.min(max, baseFontSizePx + config.opszOffset),
    );
    parts.push(`"opsz" ${Number(effective.toFixed(2))}`);
    fontOpticalSizing = "none";
  }

  if (config.wdth !== null) {
    const min = axes?.wdth?.min ?? WEBFONT_WDTH_DEFAULT_MIN;
    const max = axes?.wdth?.max ?? 151;
    const clamped = Math.max(min, Math.min(max, config.wdth));
    parts.push(`"wdth" ${Number(clamped.toFixed(2))}`);
  }

  return {
    fontVariationSettings: parts.length > 0 ? parts.join(", ") : "normal",
    fontOpticalSizing,
  };
}

interface ParsedFontFaceBlock {
  family: string;
  srcUrl: string;
  weight?: string;
  style?: string;
  stretch?: string;
  unicodeRange?: string;
}

export function parseCssFontFaces(
  cssText: string,
  baseUrl: string,
): ParsedFontFaceBlock[] {
  const blocks: ParsedFontFaceBlock[] = [];
  const faceRe = /@font-face\s*\{([^}]+)\}/gi;
  for (const match of cssText.matchAll(faceRe)) {
    const body = match[1] ?? "";
    const familyMatch = body.match(/font-family\s*:\s*['"]?([^;'"]+)['"]?/i);
    const srcMatch = body.match(/url\(\s*['"]?([^)'"]+)['"]?\s*\)/i);
    if (!familyMatch || !srcMatch) continue;
    const rawUrl = srcMatch[1]?.trim() ?? "";
    let resolvedUrl = rawUrl;
    try {
      resolvedUrl = new URL(rawUrl, baseUrl).toString();
    } catch {
      continue;
    }
    if (!isAllowedFontUrl(resolvedUrl)) continue;
    const weightMatch = body.match(/font-weight\s*:\s*([^;]+)/i);
    const styleMatch = body.match(/font-style\s*:\s*([^;]+)/i);
    const stretchMatch = body.match(/font-stretch\s*:\s*([^;]+)/i);
    const rangeMatch = body.match(/unicode-range\s*:\s*([^;]+)/i);
    blocks.push({
      family: sanitizeFamilyName(familyMatch[1] ?? ""),
      srcUrl: resolvedUrl,
      weight: weightMatch?.[1]?.trim(),
      style: styleMatch?.[1]?.trim(),
      stretch: stretchMatch?.[1]?.trim(),
      unicodeRange: rangeMatch?.[1]?.trim(),
    });
  }
  return blocks;
}

function measureSpanWidth(
  family: string,
  fontVariationSettings: string,
): number | null {
  if (typeof document === "undefined" || !document.body) return null;
  const span = document.createElement("span");
  span.textContent = "Hamburgefonstiv 0123456789";
  span.style.position = "fixed";
  span.style.left = "-9999px";
  span.style.top = "-9999px";
  span.style.visibility = "hidden";
  span.style.whiteSpace = "nowrap";
  span.style.fontSize = "24px";
  span.style.fontWeight = "500";
  span.style.fontFamily = `"${family}", monospace`;
  span.style.fontOpticalSizing = "none";
  span.style.fontVariationSettings = fontVariationSettings;
  document.body.appendChild(span);
  const width = span.getBoundingClientRect().width;
  span.remove();
  return width;
}

function probeOpszByCanvas(family: string): boolean {
  if (typeof document === "undefined") return false;
  try {
    // Compare rendered span widths first (fast, no canvas readback needed when tracking shifts)
    const wSmall = measureSpanWidth(family, '"opsz" 9');
    const wLarge = measureSpanWidth(family, '"opsz" 72');
    if (wSmall !== null && wLarge !== null && Math.abs(wSmall - wLarge) > 0.4) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

function detectWebFontAxes(
  family: string,
  hints: WebFontAxisCapabilities,
): WebFontAxisCapabilities {
  let wdth = hints.wdth;
  let opsz = hints.opsz;

  if (!wdth) {
    const wNarrow = measureSpanWidth(family, '"wdth" 50');
    const wWide = measureSpanWidth(family, '"wdth" 125');
    if (
      wNarrow !== null &&
      wWide !== null &&
      wNarrow > 0 &&
      Math.abs(wWide - wNarrow) > 1
    ) {
      wdth = { min: WEBFONT_WDTH_DEFAULT_MIN, max: WEBFONT_WDTH_DEFAULT_MAX };
    }
  }

  if (!opsz && probeOpszByCanvas(family)) {
    opsz = { min: 9, max: 72 };
  }

  return { opsz, wdth };
}

const loadCache = new Map<string, Promise<WebFontLoadResult>>();
const resolvedCache = new Map<string, WebFontLoadResult>();

const familyNames = new Map<string, string>();

function registeredFamily(source: string, italicUrl?: string) {
  const key = JSON.stringify([source, italicUrl]);
  let family = familyNames.get(key);
  if (!family) {
    family = `YA WebFont ${familyNames.size + 1}`;
    familyNames.set(key, family);
  }
  return family;
}

async function readFace(url: string) {
  if (!isAllowedFontUrl(url)) throw new Error("Use an HTTPS font URL.");
  const response = await fetch(url);
  if (!response.ok) throw new Error(`Font asset HTTP ${response.status}`);
  const buffer = await response.arrayBuffer();
  try {
    const { inspectWebFont } = await import("./webFontMetadata");
    return { buffer, metadata: inspectWebFont(buffer) };
  } catch {
    // Browsers can support formats the metadata decoder does not recognize.
    return { buffer, metadata: undefined };
  }
}

async function primaryFaceBlocks(
  parsed: ParsedWebFontSource,
): Promise<{ sourceUrl: string; blocks: ParsedFontFaceBlock[] }> {
  if (parsed.kind === "direct-font") {
    const sourceUrl = parsed.fetchUrls[0]!;
    return {
      sourceUrl,
      blocks: [{ family: parsed.family, srcUrl: sourceUrl }],
    };
  }
  let lastStatus = 0;
  for (const url of parsed.fetchUrls) {
    const response = await fetch(url);
    lastStatus = response.status;
    if (!response.ok) continue;
    const blocks = parseCssFontFaces(await response.text(), url);
    if (!blocks.length) throw new Error("No @font-face rules found");
    const familyBlocks = blocks.filter(
      (block) => block.family === blocks[0]?.family,
    );
    const latin = familyBlocks.filter(
      (block) =>
        !block.unicodeRange || /U\+0000-00FF/i.test(block.unicodeRange),
    );
    return {
      sourceUrl: url,
      blocks: latin.length ? latin : familyBlocks.slice(0, 4),
    };
  }
  throw new Error(`HTTP ${lastStatus}`);
}

export function getCachedWebFontResult(
  source: string,
  italicUrl?: string,
): WebFontLoadResult | null {
  return resolvedCache.get(registeredFamily(source, italicUrl)) ?? null;
}

export async function ensureWebFontLoaded(
  source: string,
  italicUrl?: string,
): Promise<WebFontLoadResult> {
  const parsed = parseWebFontSource(source);
  const family = registeredFamily(source, italicUrl);
  const cached = loadCache.get(family);
  if (cached) return cached;

  const task = (async (): Promise<WebFontLoadResult> => {
    if (
      typeof fetch !== "function" ||
      typeof FontFace === "undefined" ||
      typeof document === "undefined" ||
      !document.fonts
    ) {
      const fallback: WebFontLoadResult = {
        status: "loaded",
        family: parsed.family,
        axes: parsed.urlAxisHints,
      };
      resolvedCache.set(family, fallback);
      return fallback;
    }

    if (parsed.fetchUrls.length === 0) {
      const err: WebFontLoadResult = {
        status: "error",
        family: parsed.family,
        axes: EMPTY_AXES,
        error: "Use an https:// font URL or Google Fonts family name.",
      };
      resolvedCache.set(family, err);
      return err;
    }

    try {
      const { sourceUrl, blocks } = await primaryFaceBlocks(parsed);
      const loaded = await Promise.all(
        blocks.map(async (block) => {
          const { buffer, metadata } = await readFace(block.srcUrl);
          const descriptors: FontFaceDescriptors = {
            weight: block.weight ?? metadata?.weight,
            stretch:
              block.stretch ??
              (metadata?.axes.wdth
                ? `${metadata.axes.wdth.min}% ${metadata.axes.wdth.max}%`
                : undefined),
            style: block.style ?? metadata?.style,
            unicodeRange: block.unicodeRange,
          };
          const styles = [descriptors.style ?? "normal"];
          if (parsed.kind === "direct-font" && styles[0] === "normal") {
            if (metadata?.italic) styles.push("italic");
            if (metadata?.oblique) styles.push("oblique");
          }
          const faces = await Promise.all(
            styles.map((style) =>
              new FontFace(family, buffer, { ...descriptors, style }).load(),
            ),
          );
          return { faces, metadata };
        }),
      );
      const primaryFaces = loaded.flatMap((entry) => entry.faces);
      for (const face of primaryFaces) document.fonts.add(face);
      const metadata = loaded.map((entry) => entry.metadata);
      const first = metadata[0];
      const axes =
        first?.axes ?? detectWebFontAxes(family, parsed.urlAxisHints);
      let italicError: string | undefined;
      if (italicUrl) {
        try {
          const companion = await readFace(italicUrl);
          const italicFace = await new FontFace(family, companion.buffer, {
            style: "italic",
            weight: companion.metadata?.weight,
          }).load();
          for (const face of primaryFaces) {
            if (face.style === "italic") document.fonts.delete(face);
          }
          document.fonts.add(italicFace);
          metadata.push(companion.metadata);
        } catch (error) {
          italicError =
            error instanceof Error
              ? error.message
              : "Failed to load italic font";
        }
      }
      const traits = metadata.every((entry) => entry !== undefined)
        ? {
            variable: metadata.some((entry) => entry.variable),
            italic: metadata.some((entry) => entry.italic),
            bold: metadata.some((entry) => entry.bold),
            oblique: metadata.some((entry) => entry.oblique),
          }
        : undefined;
      const out: WebFontLoadResult = {
        status: "loaded",
        family: blocks[0]?.family ?? parsed.family,
        sourceUrl,
        traits,
        axes,
        italicError,
      };
      resolvedCache.set(family, out);
      return out;
    } catch (err) {
      loadCache.delete(family);
      const out: WebFontLoadResult = {
        status: "error",
        family: parsed.family,
        axes: EMPTY_AXES,
        error: err instanceof Error ? err.message : "Failed to load WebFont",
      };
      resolvedCache.set(family, out);
      return out;
    }
  })();

  loadCache.set(family, task);
  return task;
}
