import { describe, expect, it } from "vitest";
import { renderMarkdownToHtml } from "../../src/augments/markdown-augments.js";
import {
  renderSafeMarkdown,
  type SafeMarkdownRenderOptions,
} from "../../src/augments/safe-markdown.js";

const root = "/workspace/private-project";
const external = "/home/private-user/reports";
const project: SafeMarkdownRenderOptions = {
  projectFileLinks: {
    projectId: "project",
    projectPath: root,
    index: {
      knownFile: (path) =>
        ["src/main.ts", "assets/chart.png", "README", "..notes/a.md"].includes(
          path,
        ) || undefined,
      findExisting: async () => new Set(),
      has: async () => false,
      release: () => undefined,
      sourceRevision: () => 1,
    },
    fileExists: () => {
      throw new Error("No filesystem fallback in this fixture");
    },
    pathDiscovery: "known-only",
  },
};
const share: SafeMarkdownRenderOptions = {
  projectFileLinks: { ...project.projectFileLinks!, publicShare: true },
};
const pdf =
  ':codex-file-citation{path="' +
  external +
  '/final.pdf" page_number=4 artifact_kind=pdf purpose=output}';
const card =
  '::code-comment{title="[P1] Bound the request" body="Keep **the guard** and \x60limit\x60." file="src/main.ts" start=10 end=14 priority=P3}';
const followup =
  ':codex-followup[Add **charts**, *labels*, and \x60figures\x60]{prompt="Use the team’s details"}';
const visual = (path: string) =>
  "\uE200visualize\uE202" + JSON.stringify({ path }) + "\uE201";

describe("Codex citation destinations", () => {
  it("does not let later prose linkification reopen unlinked directives", async () => {
    const options: SafeMarkdownRenderOptions = {
      projectFileLinks: {
        ...share.projectFileLinks!,
        pathDiscovery: "resolve",
        index: {
          ...share.projectFileLinks!.index!,
          findExisting: async (paths) => new Set(paths),
          has: async () => true,
        },
      },
    };
    const html = await renderMarkdownToHtml(
      ':codex-file-citation{path="docs/example.pdf"} ' +
        ":codex-followup[Open \x60src/main.ts\x60]{prompt=ignore} " +
        '::codex-inline-vis{file="chart.html"}\n\nSee src/main.ts.',
      options,
    );
    expect(html).toContain(
      '<span class="ya-directive-chip">docs/example.pdf</span>',
    );
    expect(html).toContain(
      '<span class="ya-directive-followup">Open <code>src/main.ts</code></span>',
    );
    expect(html).toContain(
      '<span class="ya-directive-chip">Visualization · chart.html</span>',
    );
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain(">src/main.ts</a>.");
  });

  it("opens PDFs with the existing local file metadata and keeps page details on the label", () => {
    const html = renderSafeMarkdown(pdf);
    expect(html).toContain(
      'class="ya-directive-chip"><a href="/api/local-file?path=' +
        encodeURIComponent(external + "/final.pdf") +
        '"',
    );
    expect(html).toContain('title="' + external + '/final.pdf · pdf · output"');
    expect(html).toContain('data-ya-resource="local-file"');
    expect(html).toContain(">final.pdf · p.\u00a04</a>");
  });

  it("uses the project viewer for resolved paths and preserves percent-encoded-looking filenames", () => {
    const code =
      ':::codex-file-citation{path="docs/../src/main.ts" line_range_start=10 line_range_end=20}';
    const sheet =
      '::codex-file-citation{path="docs/a%20b.xlsx" sheet=Totals range=C27}';
    const html = renderSafeMarkdown(code + " and " + sheet, project);
    expect(html).toContain(
      'href="/projects/project/file?path=src%2Fmain.ts&amp;line=10"',
    );
    expect(html).toContain('data-ya-line="10"');
    expect(html).toContain(">main.ts:10-20</a>");
    expect(html).toContain('data-ya-path="' + root + '/docs/a%20b.xlsx"');
    expect(html).toContain("a%2520b.xlsx");
    expect(html).toContain(">a%20b.xlsx · Totals!C27</a>");
  });

  it("resolves a dotted directory name inside the project", () => {
    const source = ':codex-file-citation{path="..notes/a.md"}';
    const local = renderSafeMarkdown(source, project);
    expect(local).toContain('data-ya-path="' + root + '/..notes/a.md"');
    const shared = renderSafeMarkdown(source, share);
    expect(shared).toContain(
      'href="/projects/project/file?path=..notes%2Fa.md"',
    );
    expect(shared).not.toContain(root);
  });

  it("lets existing local file URL and home path policies handle authenticated links", () => {
    const html = renderSafeMarkdown(
      ':codex-file-citation{path="file:///tmp/report%2520final.pdf" line_range_start=7} ' +
        ':codex-file-citation{path="~/report.pdf"}',
      { ...project, localHomePaths: true },
    );
    expect(html).toContain('data-ya-path="/tmp/report%20final.pdf"');
    expect(html).toContain('data-ya-line="7"');
    expect(html).not.toContain('data-ya-path="~/report.pdf"');
    expect(html.match(/data-ya-resource="local-file"/g)).toHaveLength(2);
  });

  it.each([
    ["https://docs.google.com/document/d/ABC/edit", "Google Docs"],
    [
      "https://docs.google.com/spreadsheets/d/ABC/edit?tab=Q1%20Plan#gid=123",
      "Google Sheets",
    ],
    ["https://docs.google.com/presentation/d/ABC/edit", "Google Slides"],
    ["http://www.example.com/report?q=7#top", "example.com"],
  ])("links %s with a short label and the full URL as title", (url, label) => {
    for (const options of [project, share]) {
      const html = renderSafeMarkdown(
        ':codex-file-citation{path="' + url + '" line_range_start=9}',
        options,
      );
      expect(html).toContain(
        '<a href="' + url + '" title="' + url + '">' + label + ":9</a>",
      );
    }
  });

  it.each([
    "/tmp/a?b.pdf",
    "/tmp/a#b.pdf",
    "/tmp/a.pdf:12",
    "file:///tmp/a.pdf?raw=1",
    "file:///tmp/a.pdf#heading",
    "/tmp/a\tb.pdf",
    "../outside.pdf",
    "javascript:alert(1)",
    "https://user:password@example.com/private.pdf",
    "//example.com/report.pdf",
  ])("keeps ambiguous or unsafe destinations unlinked for %j", (path) => {
    const html = renderSafeMarkdown(
      ':codex-file-citation{path="' + path + '"}',
      project,
    );
    expect(html).toContain('class="ya-directive-chip"');
    expect(html).not.toMatch(/<a\b|data-ya-path|title=/);
    expect(renderSafeMarkdown("【F:" + path + "†L10】", project)).not.toContain(
      "<a",
    );
  });

  it("distinguishes legacy file citations from web source references", () => {
    const html = renderSafeMarkdown(
      "Proof 【F:src/main.ts†L5-L14】 【src/main.ts†L10】 【turn8search0】",
      project,
    );
    expect(html).toContain(">src/main.ts:5-14</a>");
    expect(html).toContain(">src/main.ts:10</a>");
    expect(html).toContain("path=src%2Fmain.ts&amp;line=5");
    expect(html).toContain("【turn8search0】");
  });

  it.each([
    ["【turn8search0】 ", "【src/main.ts†L5】"],
    ["【note】 ", "【src/main.ts†L5】"],
    ["【note】", "【F:src/main.ts†L5】"],
    ["\uE200visualize\uE202bad ", "【src/main.ts†L5】"],
    ["\uE200visualize\uE202bad\uE201 ", "【src/main.ts†L5】"],
  ])(
    "renders a file citation after literal marker text %j",
    (prefix, citation) => {
      const html = renderSafeMarkdown(prefix + citation, project);
      expect(html).toContain(prefix + '<span class="ya-directive-chip">');
      expect(html).toContain(
        'href="/projects/project/file?path=src%2Fmain.ts&amp;line=5"',
      );
    },
  );

  it("renders a file directive after an unfinished Visualize marker", () => {
    const prefix = "\uE200visualize\uE202bad ";
    const html = renderSafeMarkdown(
      prefix + ':codex-file-citation{path="/tmp/a.pdf"}',
    );
    expect(html).toContain(prefix + '<span class="ya-directive-chip">');
    expect(html).toContain('href="/api/local-file?path=%2Ftmp%2Fa.pdf"');
  });

  it("exposes only index-confirmed project-relative destinations and safe web URLs in shares", () => {
    const privatePath = external + "/private.pdf";
    const source = [
      pdf,
      "【F:" + privatePath + "†L4-L8】",
      ':codex-file-citation{path="' +
        root +
        '/src/main.ts" line_range_start=10 purpose="' +
        privatePath +
        '"}',
      ':codex-file-citation{path="assets/chart.png"}',
      "【README†L3】",
      ':codex-file-citation{path="' + root + '/unconfirmed.pdf"}',
      ':codex-file-citation{path="~/private.pdf"}',
      ':codex-file-citation{path="C:\\Users\\private-user\\report.pdf"}',
      ':codex-file-citation{path="https://user:secret@example.com/report.pdf"}',
      ':codex-file-citation{path="https://example.com/report.pdf"}',
      card.replace("src/main.ts", privatePath),
      '::codex-inline-vis{file="' + external + '/chart.html"}',
      visual(external + "/chart.html"),
    ].join("\n\n");
    const html = renderSafeMarkdown(source, share);
    expect(html).toContain("private.pdf:4-8</span>");
    expect(html).toContain("private.pdf:10-14</span>");
    expect(html).toContain(
      'href="/projects/project/file?path=src%2Fmain.ts&amp;line=10"',
    );
    expect(html).toContain('title="src/main.ts:10"');
    expect(html).toContain(
      'href="/projects/project/file?path=assets%2Fchart.png"',
    );
    expect(html).toContain(
      'href="/projects/project/file?path=README&amp;line=3"',
    );
    expect(html).toContain('href="https://example.com/report.pdf"');
    expect(html.match(/<a /g)).toHaveLength(4);
    expect(html).not.toMatch(
      /\/api\/local-|private-project|private-user|user:secret|private-project-file-link/,
    );
    expect(
      renderSafeMarkdown("【src/main.ts†L4】", {
        projectFileLinks: {
          ...share.projectFileLinks!,
          index: undefined,
          fileExists: () => true,
        },
      }),
    ).not.toContain("<a");
  });
});

describe("Codex directive presentation", () => {
  it("renders a display-only follow-up label without anchors or nested directives", () => {
    const html = renderSafeMarkdown(followup);
    expect(html).toContain(
      '<span class="ya-directive-followup">Add <strong>charts</strong>, <em>labels</em>, and <code>figures</code></span>',
    );
    expect(html).not.toContain("team’s details");
    const nested = renderSafeMarkdown(
      ":codex-followup[[Docs](https://example.com) <https://example.com> \x60src/main.ts\x60 ::git-stage{}]{prompt=hide}",
      project,
    );
    expect(nested).toContain("Docs");
    expect(nested).toContain("<code>src/main.ts</code>");
    expect(nested).toContain("::git-stage{}");
    expect(nested).not.toMatch(/<a\b|Staged changes|prompt=hide/);
  });

  it("places review cards after paragraphs and in tight lists with inline Markdown and trailing prose", () => {
    const after = renderSafeMarkdown(
      "A paragraph.\n   " + card + " and **more**\nNext line.",
      project,
    );
    expect(after).toContain(
      '<p>A paragraph.</p>\n<span class="ya-directive-card">',
    );
    expect(after).toContain(
      '<span class="ya-directive-badge ya-directive-badge--p1">P1</span>',
    );
    expect(after).toContain("<strong>Bound the request</strong>");
    expect(after).toContain('class="ya-directive-card__location"><a');
    expect(after).toContain(">src/main.ts:10-14</a>");
    expect(after).toContain(
      'class="ya-directive-card__body">Keep <strong>the guard</strong> and <code>limit</code>.</span>',
    );
    expect(after).toContain(" and <strong>more</strong>");
    const list = renderSafeMarkdown("- " + card + "\n- Next item", project);
    expect(list).toMatch(/<li>\s*<span class="ya-directive-card"/);
    expect(list).toContain("<li>Next item</li>");
  });

  it("renders a thematic break after a review card", () => {
    const html = renderSafeMarkdown(card + "\n---", project);
    expect(html).toContain('<span class="ya-directive-card">');
    expect(html).toMatch(/<\/span>\s*<hr \/>$/);
    expect(html).not.toContain("<h2");
  });

  it("decodes Markdown entities and escapes inside directive fragments", () => {
    const html = renderSafeMarkdown(
      ":codex-followup[**Totals** &amp; \\[details\\]]{prompt=hidden}\n\n" +
        "::code-comment{title='Check' body='Keep \\* and &lt; exactly.' file='src/main.ts'}",
      project,
    );
    expect(html).toContain("<strong>Totals</strong> &amp; [details]");
    expect(html).toContain("Keep * and &lt; exactly.");
  });

  it("clamps the range and preserves nested directives as review body text", () => {
    const html = renderSafeMarkdown(
      ':::code-comment{title="Check" body="Keep \\"one\\" and ::git-stage{}." file="src/main.ts" start=0 end=-5 priority=2}',
      project,
    );
    expect(html).toContain(
      'class="ya-directive-badge ya-directive-badge--p2">P2</span>',
    );
    expect(html).toContain(">src/main.ts:1</a>");
    expect(html).toContain('Keep "one" and ::git-stage{}.');
    expect(html).not.toContain("Staged changes");
  });

  it("renders Git receipts without repository paths and links only safe PRs", () => {
    const html = renderSafeMarkdown(
      'Done ::git-stage{cwd="C:\\repo\\"} ::git-commit{} ::git-create-branch{branch="feature/{rollout}"} ' +
        '::git-push{branch="feature/<main>"} ::git-create-pr{branch=main isDraft=true url=https://github.com/org/repo/pull/7} ' +
        "::git-create-pr{branch=other url=https://user:password@example.com/pr/7}",
    );
    expect(html.match(/ya-directive-chip--git/g)).toHaveLength(6);
    expect(html).toContain(">Staged changes</span>");
    expect(html).toContain(">Committed changes</span>");
    expect(html).toContain("Created branch <code>feature/{rollout}</code>");
    expect(html).toContain("Pushed <code>feature/&lt;main&gt;</code>");
    expect(html).toContain(
      '<a href="https://github.com/org/repo/pull/7" title="https://github.com/org/repo/pull/7">Opened draft pull request</a> <code>main</code>',
    );
    expect(html).toContain("Opened pull request <code>other</code>");
    expect(html).not.toMatch(/cwd=|C:\\repo|password/);
  });

  it("renders Visualize and artifact template labels without exposing directories", () => {
    const path = "/tmp/charts/revenue [draft] #1.html";
    const directive = '::codex-inline-vis{file="' + path + '"}';
    expect(renderSafeMarkdown(directive)).toBe(
      renderSafeMarkdown(visual(path)),
    );
    expect(renderSafeMarkdown(directive)).toContain(
      'data-ya-path="' + path + '"',
    );
    expect(
      renderSafeMarkdown('::codex-inline-vis{file="C:\\reports\\chart.htm"}'),
    ).toContain("path=C%3A%5Creports%5Cchart.htm");
    const html = renderSafeMarkdown(
      '::codex-inline-vis{file="chart.html"} ' +
        '::artifact-template{display_name="Invoice sheet" skill_name=invoice artifact_kind=spreadsheet skill_directory=/tmp/skills/invoice} ' +
        "::artifact-template{skill_name=report}",
    );
    expect(html).toContain(
      '<span class="ya-directive-chip">Visualization · chart.html</span>',
    );
    expect(html).toContain(
      '<span class="ya-directive-chip">Artifact template · Invoice sheet · spreadsheet</span>',
    );
    expect(html).toContain(
      '<span class="ya-directive-chip">Artifact template · report</span>',
    );
    expect(html).not.toMatch(/<a\b|\/tmp\/skills/);
  });

  it("omits realtime markers on their own lines and inside prose", () => {
    const marker = "::codex-realtime-inline{}";
    expect(renderSafeMarkdown(marker)).toBe("");
    expect(
      renderSafeMarkdown("First\n" + marker + "\nSecond " + marker + " end."),
    ).toBe("<p>First</p>\n<p>Second  end.</p>");
  });
});

describe("literal Codex directive boundaries", () => {
  const simple = ":codex-file-citation{path=/tmp/example.pdf}";
  it.each([
    "\x60" + simple + "\x60",
    "\x60\x60\x60text\n" + simple + "\n\x60\x60\x60",
    "    " + simple,
    "<div>\n" + simple + "\n</div>",
    "Before <span>" + simple + "</span>",
    "<!-- " + simple + " -->",
    "<a href='https://example.com'>" + simple + "</a>",
    "[" + simple + "](https://example.com)",
    "[reference]: " + simple + "\n\n[reference]",
    "\\" + simple,
    "\\:" + simple,
    "&#58;" + simple.slice(1),
    ":::" + simple,
    'Unknown :note{quoted="' + simple + '"}',
    'Unknown :note{first="C:\\repo\\" quoted="' + simple + '"}',
    "::code-comment{title=Missing file=/tmp/main.ts}",
    "Inline " + card,
    "    " + card,
    ":codex-file-citation{path=''}",
    ":codex-file-citation{}",
    ":codex-followup[   ]{prompt=hide}",
    "::codex-followup[Label]{prompt=hide}",
    "::git-push{} ::git-create-branch{} ::git-create-pr{}",
    "::codex-inline-vis{file=//host/chart.html}",
  ])("renders no directives in %j", (source) => {
    const html = renderSafeMarkdown(source);
    expect(html).not.toMatch(/ya-directive|\/api\/local-file/);
  });

  it("claims unknown quoted content even when it includes a web marker", () => {
    const webMarker = "\uE200cite\uE202turn8search0\uE201";
    const html = renderSafeMarkdown(
      ':note{value="' + webMarker + " " + simple + '"}',
    );
    expect(html).toBe('<p>:note{value="' + webMarker + " " + simple + '"}</p>');
  });

  it("keeps nested syntax inert inside escaped and unfinished attributes", () => {
    for (const source of [
      '\\:note{value="' + simple + '"}',
      ':note{value="' + simple,
      ':codex-file-citation{path="/tmp/unfinished ' + simple,
    ]) {
      expect(renderSafeMarkdown(source)).not.toMatch(
        /ya-directive|\/api\/local-file/,
      );
    }
  });

  it.each([
    pdf,
    card,
    followup,
    "::git-create-pr{branch=main isDraft=true url=https://example.com/pr/7}",
    "【F:src/main.ts†L5-L14】",
    '::codex-inline-vis{file="chart.html"}',
    '::artifact-template{display_name="Invoice" artifact_kind=spreadsheet}',
    visual("/tmp/chart.html"),
  ])("renders no partial directive for any proper prefix of %j", (source) => {
    for (let length = 0; length < source.length; length++) {
      expect(renderSafeMarkdown(source.slice(0, length), project)).not.toMatch(
        /ya-directive|\/api\/local-file/,
      );
    }
    expect(renderSafeMarkdown(source, project)).toMatch(
      /ya-directive|\/api\/local-file/,
    );
  });

  it("does not impose a count limit on valid citations in a paragraph", () => {
    const html = renderSafeMarkdown((simple + " ").repeat(512));
    expect(html.match(/ya-directive-chip/g)).toHaveLength(512);
  });
});
