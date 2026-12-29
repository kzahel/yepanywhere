import { expect, it } from "vitest";
import { renderMarkdownFilePreview } from "../../src/augments/markdown-file-preview.js";
import { renderMarkdownToHtml } from "../../src/augments/markdown-augments.js";
import { renderSafeMarkdown } from "../../src/augments/safe-markdown.js";

const done = (scope: string, summary: string) =>
  `[YA-DONE scope=${scope}]\nSummary: ${summary}\n[/YA-DONE]`;

it("shows completion blocks as rows with a Markdown summary", () => {
  const html = renderSafeMarkdown(
    `Shipped.\n${done("step", "Ran `x` for $y$, see [a](https://a.b). <b>")}\n\n${done("all", "z".repeat(400))}\nAfter.`,
  );
  expect(html).toContain("<p>Shipped.</p>");
  expect(html).toContain("<p>After.</p>");
  expect(html).toMatch(/ya-done--step.*>Done<.*<code>x<\/code>.*katex/);
  expect(html).toContain('href="https://a.b"');
  expect(html).toContain("&lt;b&gt;");
  expect(html).toMatch(/ya-done--all.*>All done<\/span> z{400}</);
  expect(html).not.toContain("YA-DONE");
});

it("leaves examples and malformed blocks as written", () => {
  const block = done("all", "Example");
  const indented = block.replace(/^/gm, "  ");
  for (const text of [
    `\`\`\`\n${block}\n\`\`\``,
    `- \`\`\`text\n${indented}\n  \`\`\``,
    `- item\n\n${indented}`,
    block.replace(/^/gm, "> "),
    block.replace("all", "some"),
    `${block.split("\n")[0]}\nSummary: Never closed`,
  ]) {
    const html = renderSafeMarkdown(text);
    expect(html, text).toContain("[YA-DONE");
    expect(html, text).not.toContain("ya-done");
  }
});

it("leaves a viewed Markdown file as written", async () => {
  const preview = await renderMarkdownFilePreview(
    done("all", "Example"),
    {},
    1,
    null,
    "full",
  );
  expect(preview).toContain("[YA-DONE");
  expect(preview).not.toContain("ya-done");
});

it("closes an open block at the end of the message only", async () => {
  const bare = "[YA-DONE scope=all]";
  expect(await renderMarkdownToHtml(`Finished.\n\n${bare}`)).toMatch(
    /<p>Finished\.<\/p>\n<span class="ya-done ya-done--all">/,
  );
  expect(
    await renderMarkdownToHtml(`Finished.\n\n${bare}\nSummary: Green.`),
  ).toMatch(/>All done<\/span> Green\.</);
  expect(await renderMarkdownToHtml(`Finish with\n${bare}`)).not.toContain(
    "ya-done",
  );
  expect(await renderMarkdownToHtml(`${bare}\n\nends a report.`)).toContain(
    `<p>${bare}</p>`,
  );
});
