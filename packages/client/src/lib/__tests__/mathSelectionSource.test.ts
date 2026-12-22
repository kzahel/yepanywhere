import { attachTexSource } from "@yep-anywhere/shared/tex-source";
import katex from "katex";
import { afterEach, describe, expect, it } from "vitest";
import { createCommentAnchor, getCommentAnchorRange } from "../commentAnchors";
import {
  extractMarkdownSnippetsFromSelection,
  getMarkdownSnippetForSubElement,
  registerMarkdownCopySource,
} from "../markdownSelectionCopy";
import { getSelectionPlainText } from "../selectionClipboard";
import { getSemanticHtmlClipboardPayload } from "../semanticHtmlClipboard";

afterEach(() => {
  document.getSelection()?.removeAllRanges();
  document.body.replaceChildren();
});

function inline(tex: string, opening = "\\("): string {
  return attachTexSource(
    katex.renderToString(tex, { output: "html" }),
    opening,
    tex,
  );
}

function display(tex: string, opening = "\\["): string {
  const html = katex.renderToString(tex, { output: "html", displayMode: true });
  return attachTexSource(`<p class='katex-block'>${html}</p>`, opening, tex);
}

function mount(html: string, source: string): HTMLElement {
  const root = document.createElement("div");
  root.innerHTML = html;
  document.body.append(root);
  registerMarkdownCopySource(root, source);
  return root;
}

function select(root: HTMLElement, configure: (range: Range) => void) {
  const range = document.createRange();
  range.selectNodeContents(root);
  configure(range);
  document.getSelection()?.addRange(range);
  return extractMarkdownSnippetsFromSelection(root);
}

function glyphs(formula: Element): Text {
  const walker = document.createTreeWalker(formula, NodeFilter.SHOW_TEXT);
  return walker.nextNode() as Text;
}

describe("selections over rendered formulas", () => {
  it("quotes a paragraph or display block as its authored source", () => {
    const source =
      "With **weight** \\(w_1\\) and \\(x_1 * y_1 * z\\).\n\n\\[\n\\sum_i a_i\n- b[1](c)\n\\]\n\nEnd.";
    const root = mount(
      `<p>With <strong>weight</strong> ${inline("w_1")} and ${inline("x_1 * y_1 * z")}.</p>${display("\\sum_i a_i\n- b[1](c)\n")}<p>End.</p>`,
      source,
    );
    const quotes = Array.from(
      root.children,
      (block) =>
        getMarkdownSnippetForSubElement(root, block as HTMLElement)?.markdown,
    );
    expect(quotes).toEqual(source.split("\n\n"));
  });

  it("finds formulas whose source is quoted, indented or in a table", () => {
    const quoted = mount(
      `<blockquote><p>See</p>${display("a\n+ b\n")}</blockquote>`,
      "> See\n> \\[\n> a\n> + b\n> \\]",
    );
    expect(select(quoted, () => {})[0]?.markdown).toBe(
      "> See\n> \\[\n> a\n> + b\n> \\]",
    );
    document.getSelection()?.removeAllRanges();

    const table = mount(
      `<table><tr><td>${inline("\\vert x\\vert  + \\Vert y\\Vert ")}</td></tr></table>`,
      "| h |\n|---|\n| \\(|x| + \\|y\\|\\) |",
    );
    expect(
      getMarkdownSnippetForSubElement(table, table.querySelector("td")!)
        ?.markdown,
    ).toBe("\\(|x| + \\|y\\|\\)");
  });

  it("takes a partly selected formula whole and leaves its neighbors", () => {
    const root = mount(
      `<p>Let ${inline("a_1", "$")} be near ${inline("b_1", "$")} here.</p>`,
      "Let $a_1$ be near $b_1$ here.",
    );
    const [snippet] = select(root, (range) => {
      range.setStart(root.querySelector("p")!.childNodes[2]!, 1);
      range.setEnd(glyphs(root.querySelectorAll("[data-tex-source]")[1]!), 1);
    });
    expect(snippet?.markdown).toBe("be near $b_1$");
    expect(getSelectionPlainText([snippet!])).toBe("be near $b_1$");
  });

  it("puts TeX in both flavors of an ordinary copy", () => {
    const root = mount(
      `<p>Value <strong>is</strong> ${inline("x < y^2")}.</p>`,
      "Value **is** \\(x < y^2\\).",
    );
    const snippets = select(root, () => {});
    expect(getSelectionPlainText(snippets)).toBe("Value is \\(x < y^2\\).");
    const rich = getSemanticHtmlClipboardPayload(
      root,
      snippets.map(({ range }) => range),
    );
    expect(rich?.html).toContain("<strong");
    expect(rich?.html).toContain("\\(x &lt; y^2\\).");
  });

  it("copies authored prose math when its typeset form is selected", () => {
    const root = mount(
      `<p>So <span class="ya-umath"><span class="ya-umath__text">λ = xᵢ</span><span class="ya-umath__tex">${katex.renderToString("\\lambda=x_i", { output: "html" })}</span></span> holds.</p>`,
      "So λ = xᵢ holds.",
    );
    const [snippet] = select(root, (range) =>
      range.setStart(glyphs(root.querySelector(".ya-umath__tex")!), 1),
    );
    expect(snippet?.markdown).toBe("λ = xᵢ holds.");
  });

  it("finds a quoted formula again after its markup is replaced", () => {
    const html = `<p>Value ${inline("x^2")} here.</p>`;
    const root = mount(html, "Value \\(x^2\\) here.");
    const anchor = createCommentAnchor(
      getMarkdownSnippetForSubElement(root, root.querySelector("p")!)!,
    );
    root.innerHTML = html;
    const range = getCommentAnchorRange(anchor);
    expect(range?.startContainer.isConnected).toBe(true);
    expect(range?.toString()).toMatch(/^Value .* here\.$/s);
  });
});
