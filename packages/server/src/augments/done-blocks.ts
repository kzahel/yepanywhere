import {
  YA_DONE_MARKER,
  parseYaDoneBlocks,
} from "@yep-anywhere/shared/transcript/yaDoneBlocks";
import type MarkdownIt from "markdown-it";
import type { StateBlock } from "markdown-it";
import type { SafeMarkdownRenderOptions } from "./safe-markdown-options.js";

const LABELS = {
  step: {
    text: "Done",
    title: "One step is done. More of the requested work remains.",
  },
  all: { text: "All done", title: "All the requested work is done." },
};

/** The last line of the block opened on `first`, or undefined. */
function lastLine(
  lineAt: (line: number) => string,
  first: number,
  endLine: number,
  endsMessage: boolean,
): number | undefined {
  for (let line = first + 1; line < endLine; line++) {
    const text = lineAt(line).trim();
    if (text === "[/YA-DONE]") return line;
    // Another block starts, so the first was never closed.
    if (text.startsWith(YA_DONE_MARKER)) return undefined;
  }
  // Mid-paragraph it may only be mentioned.
  const startsParagraph = first === 0 || !lineAt(first - 1).trim();
  return endsMessage && startsParagraph ? endLine - 1 : undefined;
}

function tokenizeDoneBlock(
  state: StateBlock,
  startLine: number,
  endLine: number,
  silent: boolean,
  endsMessage: boolean,
): boolean {
  if (state.level !== 0) return false;
  const lineAt = (line: number) =>
    state.src.slice(state.bMarks[line], state.eMarks[line]);
  if (!lineAt(startLine).trimStart().startsWith(YA_DONE_MARKER)) return false;
  const last = lastLine(lineAt, startLine, endLine, endsMessage);
  if (last === undefined) return false;
  const source = state.src.slice(state.bMarks[startLine], state.eMarks[last]);
  const [done] = parseYaDoneBlocks(source, Number.POSITIVE_INFINITY);
  if (!done) return false;
  if (silent) return true;

  const open = state.push("ya_done_open", "span", 1);
  open.block = true;
  open.info = done.scope;
  open.map = [startLine, last + 1];
  const summary = state.push("inline", "", 0);
  summary.content = done.summary;
  summary.map = [startLine, last + 1];
  summary.children = [];
  state.push("ya_done_close", "span", -1).block = true;
  state.line = last + 1;
  return true;
}

/** Renders each `[YA-DONE]` block as a row with a check mark and its summary. */
export function installDoneBlocks(
  markdown: ReturnType<typeof MarkdownIt>,
  options: () => SafeMarkdownRenderOptions,
): void {
  markdown.block.ruler.before(
    "paragraph",
    "ya_done",
    (state, startLine, endLine, silent) => {
      const { documentAnchors, endsMessage = false } = options();
      // A file's own text signals nothing.
      if (documentAnchors) return false;
      return tokenizeDoneBlock(state, startLine, endLine, silent, endsMessage);
    },
    { alt: ["paragraph"] },
  );
  markdown.renderer.rules.ya_done_open = (tokens, index) => {
    const scope = tokens[index]?.info === "all" ? "all" : "step";
    const { text, title } = LABELS[scope];
    return `<span class="ya-done ya-done--${scope}"><span class="ya-done__body"><span class="ya-done__label" title="${title}">${text}</span> `;
  };
  markdown.renderer.rules.ya_done_close = () => "</span></span>\n";
}
