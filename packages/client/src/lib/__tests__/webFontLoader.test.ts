// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  buildWebFontVariationStyle,
  DEFAULT_WEBFONT_CONFIG,
  normalizeWebFontConfig,
  parseCssFontFaces,
  parseWebFontSource,
} from "../webFontLoader";

describe("webFontLoader", () => {
  it("prepopulates Roboto Condensed when source is empty", () => {
    const parsed = parseWebFontSource("   ");
    expect(parsed.family).toBe("Roboto Condensed");
    expect(parsed.kind).toBe("google-css");
    expect(parsed.urlAxisHints).toEqual({ opsz: null, wdth: null });
  });

  it("parses Google Fonts CSS2 URL with opsz and wdth ranges", () => {
    const url =
      "https://fonts.googleapis.com/css2?family=Roboto+Flex:opsz,wdth,wght@8..144,25..151,100..1000&display=swap";
    const parsed = parseWebFontSource(url);
    expect(parsed.family).toBe("Roboto Flex");
    expect(parsed.kind).toBe("google-css");
    expect(parsed.fetchUrls).toEqual([url]);
    expect(parsed.urlAxisHints).toEqual({
      opsz: { min: 8, max: 144 },
      wdth: { min: 25, max: 151 },
    });
  });

  it("derives readable family names from direct woff2 URLs", () => {
    const url =
      "https://fonts.gstatic.com/s/youtubemarquee/v5/4C_uLib5EqLYrvNwmhJbK1iC8opN7itB.woff2";
    const parsed = parseWebFontSource(url);
    expect(parsed.family).toBe("YouTube Marquee");
    expect(parsed.kind).toBe("direct-font");
    expect(parsed.fetchUrls).toEqual([url]);
  });

  it("rejects non-https remote URLs", () => {
    const parsed = parseWebFontSource("http://example.com/font.woff2");
    expect(parsed.fetchUrls).toEqual([]);
  });

  it("omits variation axis arguments when opszOffset and wdth are null", () => {
    expect(buildWebFontVariationStyle(DEFAULT_WEBFONT_CONFIG, 16)).toEqual({
      fontVariationSettings: "normal",
      fontOpticalSizing: "auto",
    });
  });

  it("emits only configured variation axes", () => {
    const withWidth = normalizeWebFontConfig({
      source: "Roboto Flex",
      opszOffset: null,
      wdth: 75,
    });
    expect(buildWebFontVariationStyle(withWidth, 16)).toEqual({
      fontVariationSettings: '"wdth" 75',
      fontOpticalSizing: "auto",
    });

    const withBoth = normalizeWebFontConfig({
      source: "Roboto Flex",
      opszOffset: -4,
      wdth: 85,
    });
    expect(
      buildWebFontVariationStyle(withBoth, 16, {
        opsz: { min: 8, max: 144 },
        wdth: { min: 25, max: 151 },
      }),
    ).toEqual({
      fontVariationSettings: '"opsz" 12, "wdth" 85',
      fontOpticalSizing: "none",
    });
  });

  it("parses @font-face rules from Google Fonts CSS", () => {
    const css = `
      /* latin */
      @font-face {
        font-family: 'Roboto Condensed';
        font-style: normal;
        font-weight: 400 700;
        src: url(https://fonts.gstatic.com/s/robotocondensed/v27/ieVj2ZhZI2eCN5jzbjEETS9weq8-19eLDwM.woff2) format('woff2');
        unicode-range: U+0000-00FF;
      }
    `;
    const faces = parseCssFontFaces(css, "https://fonts.googleapis.com/css2");
    expect(faces).toHaveLength(1);
    expect(faces[0]).toMatchObject({
      family: "Roboto Condensed",
      weight: "400 700",
      style: "normal",
      unicodeRange: "U+0000-00FF",
    });
  });
});
