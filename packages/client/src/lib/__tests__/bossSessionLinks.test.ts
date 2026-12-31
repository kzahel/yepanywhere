import { describe, expect, it } from "vitest";
import {
  annotateBossSessionLinksHtml,
  createBossSessionLinks,
  insertSessionReference,
  matchBossSessionLinks,
} from "../bossSessionLinks";

const ASR = "d67e1bc5-1111-4a2b-8c3d-000000000001";
const UNIFY = "8c2c00be-2222-4a2b-8c3d-000000000002";
const links = createBossSessionLinks(
  [ASR, UNIFY].map((sessionId) => ({
    sessionId,
    projectId: "p" as never,
    title: sessionId,
  })),
  (projectId, sessionId) => ({
    path: `/${projectId}/${sessionId}`,
    href: `/app/${projectId}/${sessionId}`,
  }),
)!;
const linked = (text: string) =>
  matchBossSessionLinks(text, links).map((match) => [
    match.text,
    match.link.sessionId,
  ]);

it("finds a session by its id or the start of it, not by another part", () => {
  expect(links.byId(ASR)?.sessionId).toBe(ASR);
  expect(links.byId("8c2c00be")?.sessionId).toBe(UNIFY);
  // Prose may name a session by these.
  expect(links.find("000000000002")?.sessionId).toBe(UNIFY);
  expect(links.byId("000000000002")).toBeUndefined();
  expect(links.byId("8c2c00b")).toBeUndefined();
});

describe("matchBossSessionLinks", () => {
  it("links the boss's own sessions and no other hash", () => {
    expect(
      linked(
        "d67e1bc5 (ASR): fixed symlinks (c4bac05a5) and relaunched bigball-b-3b-muon-34l.\n8c2c00be: done.",
      ),
    ).toEqual([
      ["d67e1bc5", ASR],
      ["8c2c00be", UNIFY],
    ]);
    expect(linked(`See ${ASR}, then 000000000002.`)).toEqual([
      [ASR, ASR],
      ["000000000002", UNIFY],
    ]);
  });

  it("leaves short, shared and embedded text alone", () => {
    expect(linked("d67e1bc")).toEqual([]);
    // In both ids.
    expect(linked("4a2b-8c3d")).toEqual([]);
    for (const text of [
      "/tmp/d67e1bc5",
      "d67e1bc5/log",
      "d67e1bc5.jsonl",
      "x@d67e1bc5",
      "?id=d67e1bc5",
      "ad67e1bc5",
    ])
      expect(linked(text), text).toEqual([]);
  });

  it("has nothing to look for without sessions", () => {
    expect(
      createBossSessionLinks([], () => ({ path: "", href: "" })),
    ).toBeNull();
  });
});

describe("annotateBossSessionLinksHtml", () => {
  it("links prose and inline code, not code blocks or existing links", () => {
    const html =
      '<p>d67e1bc5 &amp; <code>8c2c00be</code></p><pre><code>d67e1bc5</code></pre><a href="/x">d67e1bc5</a>';
    const a = (id: string, text: string) =>
      `<a href="/app/p/${id}" data-boss-session-link="${id}">${text}</a>`;
    expect(annotateBossSessionLinksHtml(html, links)).toBe(
      `<p>${a(ASR, "d67e1bc5")} &amp; <code>${a(UNIFY, "8c2c00be")}</code></p><pre><code>d67e1bc5</code></pre><a href="/x">d67e1bc5</a>`,
    );
  });

  it("reads words across markup and entities as they are shown", () => {
    const count = (html: string) =>
      annotateBossSessionLinksHtml(html, links).split("data-boss-session-link")
        .length - 1;
    expect(count("<p>/tmp/<code>d67e1bc5</code>/out.log</p>")).toBe(0);
    expect(count("<p>x<b>d67e1bc5</b></p>")).toBe(0);
    expect(count("<p>&#100;67e1bc5</p>")).toBe(1);
    expect(count("<p>see <b>d67e1bc5</b>: ok</p>")).toBe(1);
    expect(count("<ul><li>a</li><li>d67e1bc5</li><li>b</li></ul>")).toBe(1);
    expect(count("<p>d67e1bc5, 8c2c00be, d67e1bc5</p>")).toBe(3);
  });

  it("returns the same text when there is nothing to link", () => {
    const html = "<p>c4bac05a5 <br> x</p>";
    expect(annotateBossSessionLinksHtml(html, links)).toBe(html);
    expect(annotateBossSessionLinksHtml("<p>d67e1bc5</p>", null)).toBe(
      "<p>d67e1bc5</p>",
    );
  });
});

describe("insertSessionReference", () => {
  const insert = (
    draft: string,
    at?: number | [number, number],
    focused = true,
  ) => {
    let text = draft;
    const [start, end] = Array.isArray(at) ? at : [at ?? 0, at ?? 0];
    const caret = insertSessionReference(
      {
        getDraft: () => text,
        setDraft: (next: string) => {
          text = next;
        },
        getSelectionRange: () => (at === undefined ? null : { start, end }),
        isFocused: () => focused,
      } as never,
      "d67e1bc5",
    );
    return `${text.slice(0, caret)}|${text.slice(caret)}`;
  };

  it("adds a space only where the reference would touch text", () => {
    expect(insert("")).toBe("d67e1bc5|");
    expect(insert("ask", 3)).toBe("ask d67e1bc5|");
    expect(insert("ask ", 4)).toBe("ask d67e1bc5|");
    expect(insert("ask about it", 3)).toBe("ask d67e1bc5| about it");
    expect(insert("askabout", 3)).toBe("ask d67e1bc5| about");
    expect(insert("ask (), please", 5)).toBe("ask (d67e1bc5|), please");
    expect(insert("ask\n", 4)).toBe("ask\nd67e1bc5|");
  });

  it("replaces a selection", () => {
    expect(insert("ask them now", [4, 8])).toBe("ask d67e1bc5| now");
  });

  it("goes to the end of a draft whose field has not been used", () => {
    expect(insert("ask", 0, false)).toBe("ask d67e1bc5|");
    expect(insert("ask", 0, true)).toBe("d67e1bc5| ask");
  });
});
