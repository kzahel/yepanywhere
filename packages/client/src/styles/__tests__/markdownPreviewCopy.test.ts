// @vitest-environment node

import { fileURLToPath } from "node:url";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser, BrowserContext, Page } from "@playwright/test";
import { launchTestChromium } from "../../../test/launch-test-chromium";
import katex from "katex";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { readClientStyles } from "./read-client-styles";

const semanticClipboardUrl = new URL(
  "../../lib/semanticHtmlClipboard.ts",
  import.meta.url,
);
const clipboardModifier = process.platform === "darwin" ? "Meta" : "Control";

let browser: Browser;
let context: BrowserContext;
let page: Page;
let server: Server;

describe("Markdown preview rich-text copy", () => {
  beforeAll(async () => {
    const css = await readClientStyles(
      "generated",
      "../components/MarkdownPreview.module",
      "../components/renderers/CodeOutput.module",
    ).then((css) => css.replace(/:global\(([^()]*)\)/g, "$1"));
    const { outputFiles } = await build({
      entryPoints: [fileURLToPath(semanticClipboardUrl)],
      bundle: true,
      format: "esm",
      write: false,
    });
    const mathHtml = katex.renderToString("x^2", {
      output: "htmlAndMathml",
      throwOnError: false,
    });
    server = createServer((request, response) => {
      if (request.url === "/semantic-html-clipboard.js") {
        response.setHeader("Content-Type", "text/javascript; charset=utf-8");
        response.end(outputFiles[0]!.text);
        return;
      }
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      response.end(`<!doctype html>
        <style>
          :root {
            --bg-code: #181818;
            --bg-secondary: #202020;
            --border-color: #555;
            --markdown-preview-font-size-offset: 0px;
            --markdown-preview-vspace-offset: 0px;
            --output-prose-font-family: sans-serif;
            --output-prose-font-optical-sizing: auto;
            --output-prose-font-size: 14px;
            --output-prose-font-variation-settings: normal;
            --output-prose-line-height-offset: 0px;
            --output-prose-vspace-offset: 0px;
            --text-primary: #eeeeee;
          }
          ${css}
          .important { font-weight: 650; font-style: italic; color: red; }
        </style>
        <div class="markdownPreview" data-markdown-preview>
          <div class="markdownRendered" data-markdown-rendered>
            <table><thead><tr><th>model</th><th>n</th></tr></thead></table>
            <p>Inline <code>code</code></p>
            <ol start="5"><li><span class="important">Selected words</span></li></ol>
            <p class="math-preview">Value ${mathHtml}</p>
            <pre><code>block code</code></pre>
          </div>
        </div>
        <div class="fixedFontRenderToggle" data-fixed-font-render-toggle>
          <div class="fixedFontRenderedContent" data-fixed-font-rendered__content>
            <table class="fixed-font-markdown-table">
              <thead><tr class="fixed-font-diff-added"><th class="fixed-font-diff-gutter-cell">+</th><th>name</th><th>value</th></tr></thead>
              <tbody><tr class="fixed-font-diff-added"><td class="fixed-font-diff-gutter-cell">+</td><td>new</td><td>2</td></tr></tbody>
            </table>
          </div>
        </div>
        <div id="paste-target" contenteditable="true"></div>
        <script type="module">
          import { copySemanticHtmlSelectionToClipboard } from "/semantic-html-clipboard.js";
          const preview = document.querySelector("[data-markdown-preview]");
          const renderedDiff = document.querySelector("[data-fixed-font-render-toggle]");
          preview.addEventListener("copy", (event) => {
            copySemanticHtmlSelectionToClipboard(event, preview);
          });
          renderedDiff.addEventListener("copy", (event) => {
            copySemanticHtmlSelectionToClipboard(event, renderedDiff);
          });
          window.semanticCopyReady = true;
        </script>`);
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const { port } = server.address() as AddressInfo;

    browser = await launchTestChromium();
    context = await browser.newContext({
      permissions: ["clipboard-read", "clipboard-write"],
    });
    page = await context.newPage();
    await page.goto(`http://127.0.0.1:${port}`);
    await page.waitForFunction(() =>
      Boolean(
        (window as typeof window & { semanticCopyReady?: boolean })
          .semanticCopyReady,
      ),
    );
  }, 30_000);

  afterAll(async () => {
    await context?.close();
    await browser?.close();
    await new Promise<void>((resolve, reject) => {
      server?.close((error) => (error ? reject(error) : resolve()));
    });
  });

  it("copies semantic HTML without changing the displayed dark theme", async () => {
    const displayedHeader = await page
      .locator("th")
      .first()
      .evaluate((node) => {
        const style = getComputedStyle(node);
        return { background: style.backgroundColor, color: style.color };
      });
    expect(displayedHeader).toEqual({
      background: "rgb(32, 32, 32)",
      color: "rgb(238, 238, 238)",
    });

    await page.locator("[data-markdown-rendered]").selectText();
    await page.keyboard.press(`${clipboardModifier}+c`);
    const copied = await page.evaluate(async () => {
      const item = (await navigator.clipboard.read())[0];
      if (!item) {
        throw new Error("Browser clipboard did not contain an item");
      }
      return {
        html: await (await item.getType("text/html")).text(),
        text: await (await item.getType("text/plain")).text(),
      };
    });

    expect(copied.html).toContain("<table>");
    expect(copied.html).toMatch(/<th\b[^>]*>model<\/th>/);
    expect(copied.html).not.toMatch(
      /(?:background|bgcolor|class|color|fill|stroke)\s*[:=]/i,
    );
    expect(copied.text).toContain("model");

    await page.locator("#paste-target").click();
    await page.keyboard.press(`${clipboardModifier}+v`);
    const pastedHtml = await page.locator("#paste-target").innerHTML();
    expect(pastedHtml).toContain("<table>");
    expect(pastedHtml).not.toMatch(
      /(?:background|bgcolor|class|color|fill|stroke)\s*[:=]/i,
    );
    expect(copied.html).toMatch(
      /<strong[^>]+><em>Selected words<\/em><\/strong>/,
    );
    const pasted = page
      .locator("#paste-target ol li")
      .getByText("Selected words", { exact: true });
    expect(
      await pasted.evaluate((node) => getComputedStyle(node).fontWeight),
    ).toBe("650");
    expect(
      await pasted.evaluate((node) => getComputedStyle(node).fontStyle),
    ).toBe("italic");

    const restoredHeader = await page
      .locator("th")
      .first()
      .evaluate((node) => {
        const style = getComputedStyle(node);
        return { background: style.backgroundColor, color: style.color };
      });
    expect(restoredHeader).toEqual(displayedHeader);
  });

  it("removes diff row and cell presentation from rendered table copies", async () => {
    await page.locator("#paste-target").evaluate((node) => {
      node.replaceChildren();
    });
    await page.locator(".fixed-font-markdown-table").selectText();
    await page.keyboard.press(`${clipboardModifier}+c`);
    const html = await page.evaluate(async () => {
      const item = (await navigator.clipboard.read())[0];
      if (!item) {
        throw new Error("Browser clipboard did not contain an item");
      }
      return (await item.getType("text/html")).text();
    });

    expect(html).toContain("<table>");
    expect(html).toMatch(/<th\b[^>]*>name<\/th>/);
    expect(html).toContain("<td>new</td>");
    expect(html).not.toMatch(
      /(?:background|bgcolor|class|color|fill|stroke)\s*[:=]/i,
    );

    await page.locator("#paste-target").click();
    await page.keyboard.press(`${clipboardModifier}+v`);
    const pastedHtml = await page.locator("#paste-target").innerHTML();
    expect(pastedHtml).toContain("<table>");
    expect(pastedHtml).not.toMatch(
      /(?:background|bgcolor|class|color|fill|stroke)\s*[:=]/i,
    );
  });

  it("copies KaTeX as one portable MathML branch", async () => {
    await page.locator(".math-preview").selectText();
    await page.keyboard.press(`${clipboardModifier}+c`);
    const html = await page.evaluate(async () => {
      const item = (await navigator.clipboard.read())[0];
      if (!item) {
        throw new Error("Browser clipboard did not contain an item");
      }
      return (await item.getType("text/html")).text();
    });

    expect(html).toContain("<math");
    expect(html).not.toContain("aria-hidden");
    expect(html).not.toContain("katex-html");
  });
});
