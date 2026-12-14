import { describe, expect, it } from "vitest";
import {
  parseAssistantDirectiveWithBudget,
  parseLegacyFileLineCitation,
  type QuoteEscaping,
} from "../../src/augments/codex-directive-syntax.js";

function parse(source: string, escaping: QuoteEscaping = "literal") {
  return parseAssistantDirectiveWithBudget(source, escaping, {
    remaining: source.length * 4,
  });
}

describe("Codex directive syntax", () => {
  it("accepts one to three colons and preserves the raw span and attributes", () => {
    for (const prefix of [":", "::", ":::"]) {
      const raw =
        prefix +
        'Note_2-x{ path = "reports/final draft.pdf" page=4 purpose=' +
        "'team review' }";
      expect(parse(raw + " and more")).toEqual({
        name: "Note_2-x",
        attributes: new Map([
          ["path", "reports/final draft.pdf"],
          ["page", "4"],
          ["purpose", "team review"],
        ]),
        raw,
        end: raw.length,
      });
    }
    expect(parse("::::note{}")).toBeNull();
    expect(parse(":2note{}")).toBeNull();
    expect(parse(":ñote{}")).toBeNull();
  });

  it("keeps Windows separators and handles escaped quotes according to the mode", () => {
    const windows = '::git-stage{cwd="C:\\repo\\"}';
    expect(parse(windows)?.attributes.get("cwd")).toBe("C:\\repo\\");
    expect(parse(windows, "backslash")).toBeNull();
    const escaped =
      '::code-comment{body="C:\\temp says \\"foo}\\" here" title=' +
      "'it\\'s valid'}";
    expect(parse(escaped)).toBeNull();
    expect(parse(escaped, "backslash")?.attributes).toEqual(
      new Map([
        ["body", 'C:\\temp says "foo}" here'],
        ["title", "it's valid"],
      ]),
    );
  });

  it.each([
    ":note{x=1 x=2}",
    ':note{x="a\nb"}',
    ":note{x='a\rb'}",
    ":note{x=a\nb=2}",
    ":note{x=}",
    ":note[ignored]{x=1}",
    ":codex-followup[add\ncharts]{prompt=action}",
    ":codex-followup[escaped\\\nline]{prompt=action}",
  ])("rejects malformed source %j", (source) => {
    expect(parse(source)).toBeNull();
  });

  it.each([
    "Use [nested [labels]] and \\] then \\[",
    "Inspect " + "\x60items[0]\x60",
    "Inspect " + "\x60\x60items[\x60key\x60]\x60\x60",
    "Type a " + "\x60 character",
    "Type a " + "\x60 character and \x60\x60items]\x60\x60",
    "Type a " + "\\\x60 character",
  ])(
    "keeps follow-up brackets and replays unmatched backticks in %s",
    (label) => {
      const raw = ":codex-followup[" + label + ']{prompt="Use [brackets]"}';
      expect(parse(raw + "!")?.label).toBe(label);
      expect(parse(raw + "!")?.end).toBe(raw.length);
    },
  );

  it("exhausts a shared budget across repeated malformed candidates", () => {
    const step = ":x{v=";
    const source = step.repeat(16_000);
    const budget = { remaining: source.length * 4 };
    for (let offset = 0; offset < source.length; offset += step.length) {
      expect(
        parseAssistantDirectiveWithBudget(
          source.slice(offset),
          "literal",
          budget,
        ),
      ).toBeNull();
    }
    expect(budget.remaining).toBe(0);
  });

  it("parses 512 valid citations with one shared budget", () => {
    const citation =
      ':codex-file-citation{path="reports/a%20b.pdf" page_number=4}';
    const source = (citation + " ").repeat(512);
    const budget = { remaining: source.length * 4 };
    for (
      let offset = 0;
      offset < source.length;
      offset += citation.length + 1
    ) {
      expect(
        parseAssistantDirectiveWithBudget(
          source.slice(offset),
          "literal",
          budget,
        )?.end,
      ).toBe(citation.length);
    }
    expect(budget.remaining).toBeGreaterThan(0);
  });
});

describe("legacy file and line citations", () => {
  it("accepts F: and captures the exact end of the citation", () => {
    const marker = "【F:docs/report.pdf†L5-L14】";
    expect(parseLegacyFileLineCitation(marker + " more")).toEqual({
      path: "docs/report.pdf",
      lineStart: 5,
      lineEnd: 14,
      end: marker.length,
    });
    expect(
      parseLegacyFileLineCitation("【C:\\docs\\report.pdf†L42】"),
    ).toMatchObject({
      path: "C:\\docs\\report.pdf",
      lineStart: 42,
    });
  });

  it.each([
    "【turn8search0】",
    "【a.pdf†T42】",
    "【a.pdf†L12345678】",
    "【a.pdf†L4-L】",
    "【a\nb.pdf†L4】",
    "【" + "a".repeat(1025) + "†L4】",
  ])("leaves %j untouched", (source) => {
    expect(parseLegacyFileLineCitation(source)).toBeNull();
  });
});
