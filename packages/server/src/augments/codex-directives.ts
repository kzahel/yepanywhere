import type MarkdownIt from "markdown-it";
import { isWindowsDriveAbsolutePath } from "./markdown-destination-path.js";
import { escapeHtml } from "./markdown-html-escaping.js";
import type { SafeMarkdownRenderOptions } from "./safe-markdown.js";

export function installCodexDirectives(
  md: ReturnType<typeof MarkdownIt>,
  ctx: {
    options: () => SafeMarkdownRenderOptions;
    renderLocalFileLink: (
      reference: { filePath: string },
      labelHtml: string,
    ) => string;
  },
): void {
  // Let the normal inline parser handle code and links, but stop its plain-text
  // scan at Codex's artifact marker so JSON paths never become Markdown syntax.
  const inlineTextRule = md.inline.ruler.getRules("")[0];
  if (!inlineTextRule) throw new Error("Missing Markdown inline text rule");
  const VISUALIZE_OPEN = "\uE200visualize\uE202";
  const VISUALIZE_CLOSE = "\uE201";
  const nextVisualizeMarker = new WeakMap<object, number>();
  md.inline.ruler.at("text", (state, silent) => {
    let start = nextVisualizeMarker.get(state);
    if (start === undefined || (start >= 0 && start < state.pos)) {
      start = state.src.indexOf(VISUALIZE_OPEN, state.pos);
      nextVisualizeMarker.set(state, start);
    }
    if (
      start < 0 ||
      start >= state.posMax ||
      state.linkLevel > 0 ||
      ctx.options().projectFileLinks?.publicShare
    ) {
      return inlineTextRule(state, silent);
    }
    if (start > state.pos) {
      const end = state.posMax;
      state.posMax = start;
      try {
        return inlineTextRule(state, silent);
      } finally {
        state.posMax = end;
      }
    }
    const end = state.src.indexOf(
      VISUALIZE_CLOSE,
      start + VISUALIZE_OPEN.length,
    );
    if (end >= 0 && end < state.posMax) {
      try {
        const value: unknown = JSON.parse(
          state.src.slice(start + VISUALIZE_OPEN.length, end),
        );
        const path =
          value && typeof value === "object" && "path" in value
            ? value.path
            : undefined;
        if (
          typeof path === "string" &&
          (path.startsWith("/") || isWindowsDriveAbsolutePath(path)) &&
          !path.startsWith("//") &&
          !/\p{C}/u.test(path) &&
          /\.html?$/i.test(path)
        ) {
          if (!silent) state.push("ya_visualize", "", 0).content = path;
          state.pos = end + VISUALIZE_CLOSE.length;
          return true;
        }
      } catch {
        // Incomplete or malformed markers remain readable provider text.
      }
    }
    return inlineTextRule(state, silent);
  });
  md.renderer.rules.ya_visualize = (tokens, index) => {
    const path = tokens[index]?.content ?? "";
    return ctx.renderLocalFileLink(
      { filePath: path },
      escapeHtml(path.split(/[\\/]/).pop() ?? path),
    );
  };
}
