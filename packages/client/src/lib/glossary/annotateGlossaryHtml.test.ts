import { compileGlossaryArtifact } from "@yep-anywhere/shared";
import { describe, expect, it } from "vitest";
import { annotateGlossaryHtml } from "./annotateGlossaryHtml";

function artifact() {
  const result = compileGlossaryArtifact(
    [
      {
        termMarkdown: "**published oracle**",
        definitionMarkdown: "The best published system.",
        glossaryDirectory: "",
        glossaryOrder: 0,
        rowOrder: 0,
      },
    ],
    "source-v1",
  );
  if (!result.ok) throw new Error(result.diagnostic.message);
  return result.artifact;
}

describe("annotateGlossaryHtml", () => {
  it("wraps a match without changing visible text", () => {
    const source = "<p>The published oracle wins.</p>";
    const result = annotateGlossaryHtml(source, artifact());
    const template = document.createElement("template");
    template.innerHTML = result.html;
    const term = template.content.querySelector<HTMLElement>(
      "[data-glossary-term]",
    );

    expect(result.changed).toBe(true);
    expect(template.content.textContent).toBe("The published oracle wins.");
    expect(term?.textContent).toBe("published oracle");
    expect(term?.title).toBe("published oracle: The best published system.");
    expect(term?.dataset.tooltip).toBeUndefined();
    expect(term?.tabIndex).toBe(0);
  });

  it("matches across ordinary inline formatting", () => {
    const result = annotateGlossaryHtml(
      "<p>A published <strong>oracle</strong> wins.</p>",
      artifact(),
    );
    const template = document.createElement("template");
    template.innerHTML = result.html;
    const terms = template.content.querySelectorAll("[data-glossary-term]");

    expect(terms).toHaveLength(2);
    expect(template.content.textContent).toBe("A published oracle wins.");
    expect(terms[0]?.getAttribute("tabindex")).toBe("0");
    expect(terms[0]?.getAttribute("role")).toBe("button");
    expect(terms[1]?.hasAttribute("tabindex")).toBe(false);
    expect(terms[1]?.hasAttribute("role")).toBe(false);
  });

  it("does not enter links, code, or existing tooltip owners", () => {
    const source = [
      "<p><a href='/'>published oracle</a></p>",
      "<p><code>published oracle</code></p>",
      "<p><span data-tooltip='owned'>published oracle</span></p>",
    ].join("");
    const result = annotateGlossaryHtml(source, artifact());

    expect(result).toEqual({ changed: false, html: source });
  });

  it("leaves a whole file link intact when its label contains a term", () => {
    const pathArtifact = compileGlossaryArtifact(
      [
        {
          termMarkdown: "**performance-regression-suite**",
          definitionMarkdown: "The performance regression suite.",
          glossaryDirectory: "",
          glossaryOrder: 0,
          rowOrder: 0,
        },
      ],
      "source-v2",
    );
    if (!pathArtifact.ok) throw new Error(pathArtifact.diagnostic.message);
    const path = "topics/performance-regression-suite.md";
    const source = `<a data-fixed-font-file-path="${path}" href="/file">${path}</a>`;

    const result = annotateGlossaryHtml(source, pathArtifact.artifact);

    expect(result).toEqual({ changed: false, html: source });
    expect(result.html).not.toContain("data-glossary-term");
  });

  it("does not match across block boundaries", () => {
    const result = annotateGlossaryHtml(
      "<p>published</p><p>oracle</p>",
      artifact(),
    );
    expect(result.changed).toBe(false);
  });

  it("renders only case-eligible glossary matches", () => {
    const caseArtifact = compileGlossaryArtifact(
      [
        {
          termMarkdown: "**YA**",
          definitionMarkdown: "Yep Anywhere.",
          glossaryDirectory: "",
          glossaryOrder: 0,
          rowOrder: 0,
        },
      ],
      "source-case",
    );
    if (!caseArtifact.ok) throw new Error(caseArtifact.diagnostic.message);

    const result = annotateGlossaryHtml(
      "<p>YA Ya ya</p>",
      caseArtifact.artifact,
    );
    const template = document.createElement("template");
    template.innerHTML = result.html;
    const terms = template.content.querySelectorAll("[data-glossary-term]");

    expect(terms).toHaveLength(1);
    expect(terms[0]?.textContent).toBe("YA");
    expect(template.content.textContent).toBe("YA Ya ya");
  });

  it("annotates backticked codenames inside inline code but keeps fenced code and plain terms excluded", () => {
    const codeArtifact = compileGlossaryArtifact(
      [
        {
          termMarkdown: "future-training-compatible, `ftc`",
          definitionMarkdown: "FTC program.",
          glossaryDirectory: "",
          glossaryOrder: 0,
          rowOrder: 0,
        },
        {
          termMarkdown: "`nc`",
          definitionMarkdown: "Non-redistributable subset.",
          glossaryDirectory: "",
          glossaryOrder: 0,
          rowOrder: 1,
        },
        {
          termMarkdown: "pilots",
          definitionMarkdown: "Pilot runs.",
          glossaryDirectory: "",
          glossaryOrder: 0,
          rowOrder: 2,
        },
      ],
      "source-codenames",
    );
    if (!codeArtifact.ok) throw new Error(codeArtifact.diagnostic.message);

    const source =
      "<p>Runs <code>ftc-nc-pilots-stack-v1</code> and <code>encoding</code>.</p>" +
      "<pre><code>ftc-nc-pilots-stack-v1</code></pre>";
    const result = annotateGlossaryHtml(source, codeArtifact.artifact);
    const template = document.createElement("template");
    template.innerHTML = result.html;
    const inlineTerms = Array.from(
      template.content.querySelectorAll("p code [data-glossary-term]"),
    ).map((el) => el.textContent);
    const fencedTerms = template.content.querySelectorAll(
      "pre [data-glossary-term]",
    );

    expect(result.changed).toBe(true);
    expect(inlineTerms).toEqual(["ftc", "nc"]);
    expect(fencedTerms).toHaveLength(0);
    expect(template.content.textContent).toBe(
      "Runs ftc-nc-pilots-stack-v1 and encoding.ftc-nc-pilots-stack-v1",
    );
  });
});
