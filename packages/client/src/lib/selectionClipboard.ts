import type { MarkdownSelectionSnippet } from "./markdownSelectionSnippet";
import { restoreFormulaSources } from "./mathSelectionSource";

const BLOCK_ELEMENTS = new Set([
  "BLOCKQUOTE",
  "DIV",
  "H1",
  "H2",
  "H3",
  "H4",
  "H5",
  "H6",
  "LI",
  "P",
  "PRE",
  "TR",
]);

/** Copy the visible selection, with formulas as TeX, without reconstructing Markdown syntax. */
export function getSelectionPlainText(
  snippets: readonly MarkdownSelectionSnippet[],
): string {
  return snippets
    .map((snippet) => {
      // Highlighted source has exact offsets, including indentation/newlines.
      if (snippet.sourceStart !== undefined) return snippet.selectedText;
      return getVisibleSelectionText(snippet.range.cloneContents());
    })
    .join("\n\n");
}

function leadingNewlines(text: string): number {
  let count = 0;
  while (text[count] === "\n") count += 1;
  return count;
}

function trailingNewlines(text: string): number {
  let count = 0;
  while (text[text.length - 1 - count] === "\n") count += 1;
  return count;
}

/** Read a cloned selection, retaining structural line breaks and excluding UI. */
export function getVisibleSelectionText(fragment: ParentNode & Node): string {
  restoreFormulaSources(fragment);
  // Without a recorded source, keep the glyphs unless MathML repeats them.
  for (const visual of fragment.querySelectorAll(".katex-html"))
    if (visual.previousElementSibling) visual.remove();
  for (const ignored of fragment.querySelectorAll(
    '[data-markdown-copy-ignore="true"], annotation, script, style',
  ))
    ignored.remove();
  const text = (node: Node): { content: string; boundary: number } => {
    if (node.nodeType === Node.TEXT_NODE)
      return { content: node.textContent ?? "", boundary: 0 };
    const element = node instanceof Element ? node : null;
    if (element?.tagName === "BR") return { content: "\n", boundary: 0 };
    if (element?.tagName === "TR") {
      const cells = Array.from((element as HTMLTableRowElement).cells);
      return {
        content: cells.map((cell) => text(cell).content).join("\t"),
        boundary: 1,
      };
    }
    // Joined once at the end: inspecting the text built so far for every child
    // is quadratic, and froze a quote in a 3,000-paragraph file for seconds.
    const parts: string[] = [];
    let trailing = 0;
    let previousBoundary = 0;
    for (const child of node.childNodes) {
      const part = text(child);
      if (!part.content) continue;
      if (parts.length > 0) {
        const boundary = Math.max(previousBoundary, part.boundary);
        const added = boundary - trailing - leadingNewlines(part.content);
        if (added > 0) {
          parts.push("\n".repeat(added));
          trailing += added;
        }
      }
      parts.push(part.content);
      const ending = trailingNewlines(part.content);
      trailing = ending === part.content.length ? trailing + ending : ending;
      previousBoundary = part.boundary;
    }
    return {
      content: parts.join(""),
      boundary:
        element && BLOCK_ELEMENTS.has(element.tagName)
          ? element.tagName === "P"
            ? 2
            : 1
          : 0,
    };
  };
  return text(fragment).content;
}
