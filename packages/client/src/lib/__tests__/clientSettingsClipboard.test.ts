import { describe, expect, it } from "vitest";
import {
  CLIENT_SETTINGS_DOCUMENT_KIND,
  ClientSettingsDocumentError,
  diffClientSettings,
  formatClientSettingsDocument,
  parseClientSettingsDocument,
} from "../clientSettingsClipboard";
import {
  BROWSER_SETTINGS_BACKUP_KEYS,
  NON_PORTABLE_BROWSER_SETTINGS_KEYS,
} from "../browserSettingsBackup";
import { BROWSER_LOCAL_KEYS, UI_KEYS } from "../storageKeys";

function problemOf(text: string): string | null {
  try {
    parseClientSettingsDocument(text);
    return null;
  } catch (error) {
    if (error instanceof ClientSettingsDocumentError) return error.problem;
    throw error;
  }
}

describe("client settings clipboard document", () => {
  it("round-trips the portable settings with source and time", () => {
    const text = formatClientSettingsDocument(
      { [UI_KEYS.theme]: "verydark", [UI_KEYS.fontSize]: "large" },
      "linux:3400",
      new Date("2026-10-07T12:00:00.000Z"),
    );

    const { document, ignoredKeys } = parseClientSettingsDocument(
      `\n  ${text}\n`,
    );

    expect(document).toMatchObject({
      kind: CLIENT_SETTINGS_DOCUMENT_KIND,
      version: 2,
      sourceHost: "linux:3400",
      copiedAt: "2026-10-07T12:00:00.000Z",
      settings: { [UI_KEYS.theme]: "verydark", [UI_KEYS.fontSize]: "large" },
    });
    expect(document.settings[UI_KEYS.tooltipFontSizeOffset]).toBeNull();
    expect(ignoredKeys).toEqual([]);
  });

  it("drops non-portable keys, including credentials, and reports them", () => {
    const text = JSON.stringify({
      kind: CLIENT_SETTINGS_DOCUMENT_KIND,
      version: 1,
      settings: {
        [UI_KEYS.theme]: "light",
        [BROWSER_LOCAL_KEYS.xaiSttApiKey]: "secret",
        "yep-anywhere-future-setting": "on",
      },
    });

    const { document, ignoredKeys } = parseClientSettingsDocument(text);

    expect(document.settings).toEqual({ [UI_KEYS.theme]: "light" });
    expect(ignoredKeys).toEqual([
      BROWSER_LOCAL_KEYS.xaiSttApiKey,
      "yep-anywhere-future-setting",
    ]);
  });

  it("classifies every registered key exactly once and exports every stored portable override", () => {
    const registered = [
      ...Object.values(UI_KEYS),
      ...Object.values(BROWSER_LOCAL_KEYS),
    ];
    expect(
      [
        ...BROWSER_SETTINGS_BACKUP_KEYS,
        ...NON_PORTABLE_BROWSER_SETTINGS_KEYS,
      ].sort(),
    ).toEqual(registered.sort());
    const values = Object.fromEntries(
      registered.map((key) => [key, '"stored"']),
    );
    const { document } = parseClientSettingsDocument(
      formatClientSettingsDocument(values, "sender"),
    );
    expect(document.settings).toEqual(
      Object.fromEntries(
        BROWSER_SETTINGS_BACKUP_KEYS.map((key) => [key, '"stored"']),
      ),
    );
  });

  it("keeps WebFont rows tied to a local source on the device that uses them", () => {
    const local = {
      [UI_KEYS.titleFont]: "webfont",
      [UI_KEYS.titleWebFont]: JSON.stringify({
        source: "Example",
        italicUrl: "https://127.0.0.1/font.woff2",
      }),
      [UI_KEYS.fontSize]: "110",
    };
    const fromLocal = JSON.parse(formatClientSettingsDocument(local, "sender"));
    expect(fromLocal.settings).not.toHaveProperty(UI_KEYS.titleFont);
    expect(fromLocal.settings).not.toHaveProperty(UI_KEYS.titleWebFont);
    expect(fromLocal.settings[UI_KEYS.fontSize]).toBe("110");
    const publicFont = JSON.stringify({
      source: "https://fonts.example.org/a.woff2",
      wdth: 90,
    });
    const text = formatClientSettingsDocument(
      { [UI_KEYS.titleWebFont]: publicFont },
      "sender",
    );
    expect(
      parseClientSettingsDocument(text).document.settings[UI_KEYS.titleWebFont],
    ).toBe(publicFont);
    const received = parseClientSettingsDocument(text, local);
    expect(received.ignoredKeys).toEqual(
      expect.arrayContaining([UI_KEYS.titleFont, UI_KEYS.titleWebFont]),
    );
  });

  it("merges legacy copies without resetting preferences their sender omitted", () => {
    const { document } = parseClientSettingsDocument(
      JSON.stringify({
        kind: CLIENT_SETTINGS_DOCUMENT_KIND,
        version: 1,
        settings: { [UI_KEYS.fontSize]: "120" },
      }),
    );
    expect(
      diffClientSettings({ [UI_KEYS.theme]: "dark" }, document.settings),
    ).toEqual([{ key: UI_KEYS.fontSize, from: null, to: "120" }]);
  });

  it("rejects text that is not a supported settings document", () => {
    expect(problemOf("hello")).toBe("not-json");
    expect(problemOf('{"kind":"other","version":1,"settings":{}}')).toBe(
      "wrong-kind",
    );
    expect(problemOf("[]")).toBe("wrong-kind");
    expect(
      problemOf(
        `{"kind":"${CLIENT_SETTINGS_DOCUMENT_KIND}","version":3,"settings":{}}`,
      ),
    ).toBe("unsupported-version");
    expect(
      problemOf(
        `{"kind":"${CLIENT_SETTINGS_DOCUMENT_KIND}","version":1,"settings":{"${UI_KEYS.theme}":1}}`,
      ),
    ).toBe("malformed");
  });

  it("lists every portable key whose value would change, including resets", () => {
    const changes = diffClientSettings(
      { [UI_KEYS.theme]: "light", [UI_KEYS.fontSize]: "large" },
      {
        [UI_KEYS.theme]: "verydark",
        [UI_KEYS.tabSize]: "4",
        [UI_KEYS.fontSize]: null,
      },
    );

    expect(changes).toEqual(
      expect.arrayContaining([
        { key: UI_KEYS.theme, from: "light", to: "verydark" },
        { key: UI_KEYS.fontSize, from: "large", to: null },
        { key: UI_KEYS.tabSize, from: null, to: "4" },
      ]),
    );
    expect(changes).toHaveLength(3);
  });
});
