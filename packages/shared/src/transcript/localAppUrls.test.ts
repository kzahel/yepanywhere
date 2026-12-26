import { describe, expect, it } from "vitest";
import { localAppUrls } from "./localAppUrls.js";

describe("localAppUrls", () => {
  it("strips trailing colons and unbalanced closing parens/brackets from Markdown links", () => {
    expect(
      localAppUrls(
        "See [Talk](http://artifacts.localhost:3400/a/tok123/talk.html): and [App](http://localhost:5173/play]).",
      ),
    ).toEqual([
      "http://artifacts.localhost:3400/a/tok123/talk.html",
      "http://localhost:5173/play",
    ]);
  });

  it("preserves balanced parentheses inside URLs while stripping outer Markdown punctuation", () => {
    expect(
      localAppUrls(
        "[Doc](http://artifacts.localhost:3400/a/tok123/report(v2).html):",
      ),
    ).toEqual(["http://artifacts.localhost:3400/a/tok123/report(v2).html"]);
  });

  it("skips template placeholders and non-loopback non-artifact URLs", () => {
    expect(
      localAppUrls(
        // biome-ignore lint/suspicious/noTemplateCurlyInString: testing literal template placeholder rejection.
        "https://example.com/docs http://127.0.0.1:${PORT}/ http://127.0.0.1:4173/app",
      ),
    ).toEqual(["http://127.0.0.1:4173/app"]);
  });
});
