import { readFileSync } from "node:fs";
import { katex as markdownItKatex } from "@mdit/plugin-katex";
import katex from "katex";
import {
  linkifyToHtml,
  normalizeTexForKatex,
  paperKatexMacros,
} from "@yep-anywhere/shared";
import { attachTexSource } from "@yep-anywhere/shared/tex-source";
import MarkdownIt, {
  type Env,
  type Renderer,
  type RendererRule,
  type StateBlock,
  type StateCore,
  type Token,
} from "markdown-it";
import sanitizeHtml from "sanitize-html";
import { installCodexDirectives } from "./codex-directives.js";
import { installMarkdownCitations } from "./markdown-citations.js";
import { isWindowsDriveAbsolutePath } from "./markdown-destination-path.js";
import { escapeHtml } from "./markdown-html-escaping.js";
import {
  resolveLocalMarkdownHref,
  resolveLocalMarkdownImage,
  siteRelativeReference,
} from "./markdown-local-destinations.js";
import {
  formatLocalPathReference,
  getExtension,
  getFileName,
  isMarkdownExtension,
  type LocalPathReference,
  renderDirectLocalImage,
  renderLocalFileLink,
  renderLocalFileLinkOpen,
  renderLocalMediaLink,
  renderLocalMediaLinkParts,
} from "./markdown-local-links.js";
import { IMAGE_EXTENSIONS, MEDIA_EXTENSIONS } from "./markdown-media-types.js";
import {
  getProjectPathFlavor,
  type ProjectFileCodeLink,
  renderProjectFileCodeLink,
  renderProjectFileLinkOpen,
  resolveProjectFileCodeReference,
  resolveProjectPath,
} from "./markdown-project-file-links.js";
import { repairWindowsDriveMarkdownDestinations } from "./markdown-windows-drive-paths.js";
import type { SafeMarkdownRenderOptions } from "./safe-markdown-options.js";
export { escapeHtml } from "./markdown-html-escaping.js";
export {
  getExtension as getLocalPathExtension,
  isLocalFilePath,
  localMediaApiUrl,
  renderLocalFileLink,
  renderLocalFileLinkOpen,
  renderLocalMediaLink,
} from "./markdown-local-links.js";
export { renderProjectFileViewerLink } from "./markdown-project-file-links.js";
export type { SafeMarkdownRenderOptions } from "./safe-markdown-options.js";
import { sourceLineStartOffsets } from "./source-lines.js";
import { renderTaskListItems } from "./markdown-task-list-items.js";
import { MATHML_LAYOUT_ATTRIBUTES, MATHML_TAGS } from "./mathml-allowlist.js";
import { installTableMathPipes } from "./table-math-pipes.js";
import { renderUnicodeScripts } from "./unicode-math.js";
import {
  findUnicodeMath,
  loadUnicodeMathParams,
  type UnicodeMathParams,
  unicodeMathToKatexSource,
} from "./unicode-math-recognizer.js";

const ALLOWED_LINK_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const ALLOWED_IMAGE_PROTOCOLS = new Set(["http:", "https:"]);

/**
 * Prefix on every id a rendered document defines, as GitHub uses, so a
 * document's `root` or `app` cannot collide with or clobber the page's own
 * elements.
 */
const DOCUMENT_ANCHOR_ID_PREFIX = "user-content-";

let activeRenderOptions: SafeMarkdownRenderOptions = {};
let projectFileCodeLinkCache = new Map<string, ProjectFileCodeLink | null>();

const LITERAL_MATH_META = "yaLiteralMath";

function preserveUnclosedMathBlocks(state: StateCore): void {
  let lineStarts: number[] | undefined;
  for (const token of state.tokens) {
    if (token.type !== "math_block" || !token.map) continue;
    lineStarts ??= sourceLineStartOffsets(state.src);
    const start = lineStarts[token.map[0]] ?? state.src.length;
    const end = lineStarts[token.map[1]] ?? state.src.length;
    const raw = state.src.slice(start, end);
    const closing = token.markup === "\\[" ? "\\]" : token.markup;
    const trimmed = raw.trimEnd();
    if (trimmed.length > closing.length && trimmed.endsWith(closing)) continue;

    token.meta ??= {};
    token.meta[LITERAL_MATH_META] = raw;
  }
}

const MARKDOWN_SANITIZE_OPTIONS = {
  allowedTags: [
    ...MATHML_TAGS,
    "a",
    "blockquote",
    "br",
    "button",
    "code",
    "del",
    "em",
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "hr",
    "img",
    "input",
    "li",
    "ol",
    "p",
    "pre",
    "span",
    "strong",
    "table",
    "tbody",
    "td",
    "th",
    "thead",
    "tr",
    "ul",
  ],
  allowedAttributes: {
    a: [
      "href",
      "title",
      "class",
      "data-media-type",
      "data-ya-resource",
      "data-ya-path",
      "data-ya-project-id",
      "data-ya-private-project-file-link",
      "data-ya-line",
      "data-ya-line-end",
      "data-ya-column",
      "data-ya-render-markdown",
      "data-ya-download",
      "data-ya-media-type",
    ],
    button: [
      "type",
      "class",
      "data-media-path",
      "data-media-type",
      "data-expanded",
      "aria-label",
      "aria-expanded",
      "title",
    ],
    code: ["class"],
    img: [
      "src",
      "alt",
      "title",
      "data-ya-resource",
      "data-ya-path",
      "data-ya-media-type",
    ],
    input: ["type", "checked", "disabled"],
    ol: ["start"],
    span: [
      "class",
      "data-media-path",
      "data-media-type",
      "data-expanded",
      "data-ya-script",
    ],
    td: ["align", "colspan", "rowspan"],
    th: ["align", "colspan", "rowspan"],
    ...Object.fromEntries(
      MATHML_TAGS.filter((tag) => tag !== "annotation").map((tag) => [
        tag,
        MATHML_LAYOUT_ATTRIBUTES,
      ]),
    ),
    annotation: ["encoding"],
  },
  allowedSchemes: ["http", "https", "mailto"],
  allowedSchemesByTag: {
    a: ["http", "https", "mailto"],
    img: ["http", "https"],
  },
  allowedSchemesAppliedToAttributes: ["href", "src"],
  allowProtocolRelative: false,
  disallowedTagsMode: "escape" as const,
};

const DOCUMENT_ANCHOR_TAGS = ["a", "h1", "h2", "h3", "h4", "h5", "h6"];

/** An id or fragment usable as written: non-empty, no whitespace or controls. */
function isDocumentAnchorName(name: string): boolean {
  return name !== "" && !/[\p{C}\s]/u.test(name);
}

function documentAnchorId(name: string): string {
  return name.startsWith(DOCUMENT_ANCHOR_ID_PREFIX)
    ? name
    : `${DOCUMENT_ANCHOR_ID_PREFIX}${name}`;
}

/**
 * Keep a target's `id`, or a legacy `<a name>`, as one prefixed `id`, and aim
 * a `#fragment` href at it. Every id and fragment in a document render passes
 * here, generated heading slugs and Markdown links included, so the prefix
 * has one owner.
 */
function prefixDocumentAnchorId(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const { id, name, ...rest } = attribs;
  const anchor = id ?? (tagName === "a" ? name : undefined);
  if (anchor !== undefined && isDocumentAnchorName(anchor)) {
    rest.id = documentAnchorId(anchor);
  }
  const fragment = rest.href?.startsWith("#") ? rest.href.slice(1) : null;
  if (fragment !== null && isDocumentAnchorName(fragment)) {
    rest.href = `#${documentAnchorId(fragment)}`;
  }
  return { tagName, attribs: rest };
}

const markdownAllowedAttributes: Record<string, string[]> =
  MARKDOWN_SANITIZE_OPTIONS.allowedAttributes;

const DOCUMENT_SANITIZE_OPTIONS = {
  ...MARKDOWN_SANITIZE_OPTIONS,
  allowedAttributes: {
    ...markdownAllowedAttributes,
    ...Object.fromEntries(
      DOCUMENT_ANCHOR_TAGS.map((tag) => [
        tag,
        [...(markdownAllowedAttributes[tag] ?? []), "id"],
      ]),
    ),
  },
  transformTags: Object.fromEntries(
    DOCUMENT_ANCHOR_TAGS.map((tag) => [tag, prefixDocumentAnchorId]),
  ),
};

const LINK_SUFFIXES: unique symbol = Symbol("safeMarkdownLinkSuffixes");
const HEADING_SLUGGER: unique symbol = Symbol("safeMarkdownHeadingSlugger");

interface SafeMarkdownEnvironment extends Env {
  [LINK_SUFFIXES]?: string[];
  [HEADING_SLUGGER]?: HeadingSlugger;
}

/** GitHub's heading slug: lowercase, punctuation dropped, spaces to `-`. */
function headingSlugBase(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\p{Pc} -]/gu, "")
    .replace(/ /g, "-");
}

/** Repeated slugs become `x-1`, `x-2`, skipping any already taken. */
class HeadingSlugger {
  private readonly occurrences = new Map<string, number>();

  slug(base: string): string {
    let slug = base;
    while (this.occurrences.has(slug)) {
      const count = (this.occurrences.get(base) ?? 0) + 1;
      this.occurrences.set(base, count);
      slug = `${base}-${count}`;
    }
    this.occurrences.set(slug, 0);
    return slug;
  }
}

/** Heading text as a reader sees it, including inline code. */
function inlinePlainText(tokens: readonly Token[]): string {
  return tokens
    .map((token) => {
      if (token.type === "text" || token.type === "code_inline") {
        return token.content;
      }
      if (token.type === "softbreak" || token.type === "hardbreak") {
        return " ";
      }
      return token.children ? inlinePlainText(token.children) : "";
    })
    .join("");
}

function headingSlugBaseAt(tokens: readonly Token[], index: number): string {
  const inline = tokens[index + 1];
  return inline?.type === "inline"
    ? headingSlugBase(inlinePlainText(inline.children ?? []))
    : "";
}

function renderHeadingOpen(
  tokens: Token[],
  index: number,
  options: Parameters<RendererRule>[2],
  environment: Env | undefined,
  renderer: Renderer,
): string {
  const token = tokens[index];
  if (!token) return "";
  const slugger = (environment as SafeMarkdownEnvironment | undefined)?.[
    HEADING_SLUGGER
  ];
  const base = slugger ? headingSlugBaseAt(tokens, index) : "";
  // Unprefixed: the document sanitizer prefixes every id it keeps.
  if (slugger && base) token.attrSet("id", slugger.slug(base));
  return renderer.renderToken(tokens, index, options);
}

/**
 * A `#fragment` link kept as written when rendering a whole document; the
 * document sanitizer then aims it at the prefixed id.
 */
function documentFragmentHref(href: string): string | null {
  if (!activeRenderOptions.documentAnchors) return null;
  const trimmed = href.trim();
  return trimmed.startsWith("#") && isDocumentAnchorName(trimmed.slice(1))
    ? trimmed
    : null;
}

// KaTeX output is generated inside the markdown renderer and stashed in
// this buffer; the renderer emits placeholder spans that survive
// sanitize-html unchanged, and we substitute the real HTML back in
// after sanitization. This keeps katex's complex span/svg markup out
// of the sanitize allowlist while still running the rest of the
// markdown through strict sanitization.
//
// Safe as module state because `renderSafeMarkdown` is synchronous and
// Node is single-threaded — no interleaving is possible between reset
// and substitute.
let katexBuffer: string[] = [];

function storeKatexPlaceholder(html: string, _displayMode: boolean): string {
  const id = katexBuffer.length;
  katexBuffer.push(html);
  return `<span class="yepkatex-placeholder yepkatex-id-${id}"></span>`;
}

// Trained recognizer parameters (binary "UMB1", about 5 KB), copied into
// dist by scripts/copy-server-assets.mjs. Read on first use, like the
// other server assets, so importing this module does no file I/O.
let unicodeMathParams: UnicodeMathParams | undefined;
function unicodeMathParamsOnce(): UnicodeMathParams {
  unicodeMathParams ??= loadUnicodeMathParams(
    readFileSync(new URL("./unicode-math-params.bin", import.meta.url)),
  );
  return unicodeMathParams;
}

// Inference is optional decoration; neither its arrays nor KaTeX's potentially
// quadratic glyph combining may scale to arbitrary generated text blocks.
const MAX_INFERRED_MATH_TEXT_UNITS = 16_384;
const MAX_INFERRED_MATH_REGION_UNITS = 2_048;

/**
 * KaTeX HTML for a recognised region, or null when KaTeX rejects it or has
 * no metrics for one of its glyphs (it reports those only through
 * console.warn, so the warning is captured for this synchronous call).
 */
function typesetUnicodeMath(region: string): string | null {
  if (region.length > MAX_INFERRED_MATH_REGION_UNITS) return null;
  const warn = console.warn;
  let missingGlyph = false;
  console.warn = () => {
    missingGlyph = true;
  };
  try {
    const html = katex.renderToString(unicodeMathToKatexSource(region), {
      output: "html",
      throwOnError: true,
      strict: false,
      trust: false,
      maxExpand: 1000,
    });
    return missingGlyph ? null : html;
  } catch {
    return null;
  } finally {
    console.warn = warn;
  }
}

/**
 * One prose text run as HTML. Undelimited math the recognizer finds is
 * emitted twice: the authored text (with the Unicode script redraw) shown
 * by default, and a KaTeX rendering hidden until the client's Unicode math
 * setting reveals it. A region KaTeX rejects stays plain text.
 */
function renderProseText(text: string): string {
  if (text.length > MAX_INFERRED_MATH_TEXT_UNITS) {
    return renderUnicodeScripts(text);
  }
  const regions = findUnicodeMath(unicodeMathParamsOnce(), text);
  if (!regions.length) return renderUnicodeScripts(text);
  let html = "";
  let last = 0;
  for (const [start, end] of regions) {
    const typeset = typesetUnicodeMath(text.slice(start, end));
    if (typeset === null) continue;
    const region = text.slice(start, end);
    html += renderUnicodeScripts(text.slice(last, start));
    html += `<span class="ya-umath"><span class="ya-umath__text">${renderUnicodeScripts(region)}</span><span class="ya-umath__tex">${storeKatexPlaceholder(typeset, false)}</span></span>`;
    last = end;
  }
  return html + renderUnicodeScripts(text.slice(last));
}

function renderLinkOpen(
  tokens: Token[],
  index: number,
  _options: Parameters<RendererRule>[2],
  environment: Env | undefined,
): string {
  const token = tokens[index];
  if (!token) return "";
  const href = String(token.attrGet("href") ?? "");
  const title = token.attrGet("title")?.toString();
  const projectOptions = activeRenderOptions.projectFileLinks;
  const siteHref =
    documentFragmentHref(href) ??
    siteRelativeReference(href, activeRenderOptions);
  const localPath =
    siteHref === null
      ? resolveLocalMarkdownHref(href, activeRenderOptions, {
          parentSegments: true,
          fileUrls:
            !!projectOptions &&
            !projectOptions.publicShare &&
            activeRenderOptions.localFileBasePath === undefined,
        })
      : null;
  let open = "";
  let close = "";

  if (localPath) {
    const ext = getExtension(localPath.filePath);
    if (MEDIA_EXTENSIONS.has(ext)) {
      const parts = renderLocalMediaLinkParts(localPath, ext);
      open = parts.open;
      close = parts.close;
    } else {
      const projectTarget = projectOptions
        ? resolveProjectFileCodeReference(
            formatLocalPathReference(localPath),
            projectOptions,
            activeRenderOptions,
            projectFileCodeLinkCache,
          )
        : null;
      open =
        projectOptions && projectTarget
          ? renderProjectFileLinkOpen(projectOptions, projectTarget, {
              title: title ?? formatLocalPathReference(localPath),
            })
          : renderLocalFileLinkOpen(localPath, {
              renderMarkdown: isMarkdownExtension(ext),
              title: title ?? formatLocalPathReference(localPath),
            });
      close = "</a>";
    }
  } else {
    const safeHref = siteHref ?? sanitizeUrl(href);
    if (safeHref) {
      const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
      open = `<a href="${escapeHtml(safeHref)}"${titleAttr}>`;
      close = "</a>";
    }
  }

  const safeEnvironment = environment as SafeMarkdownEnvironment | undefined;
  const suffixes = safeEnvironment?.[LINK_SUFFIXES] ?? [];
  suffixes.push(close);
  if (safeEnvironment) safeEnvironment[LINK_SUFFIXES] = suffixes;
  return open;
}

function renderLinkClose(
  _tokens: Token[],
  _index: number,
  _options: Parameters<RendererRule>[2],
  environment: Env | undefined,
): string {
  const suffixes = (environment as SafeMarkdownEnvironment | undefined)?.[
    LINK_SUFFIXES
  ];
  return suffixes?.pop() ?? "";
}

/**
 * Escape code text, turning bare `http(s)` URLs into anchors.
 *
 * Prose autolinks already, so a URL that lands in a fenced block or inline
 * code was the one thing on screen that had to be selected and copied. The
 * text still reads exactly as written; only the anchor is added, and only for
 * a URL the shared linkifier accepts.
 *
 * The anchor stays in the same document, like every other link this renderer
 * emits: `MARKDOWN_SANITIZE_OPTIONS` allows neither `target` nor `rel` on an
 * anchor, so asking for a new tab here would be markup the sanitizer drops.
 */
function escapeCodeWithLinks(text: string): string {
  return linkifyToHtml(text, { external: false }, escapeHtml);
}

function renderCodeInline(tokens: Token[], index: number): string {
  const text = tokens[index]?.content ?? "";
  return (
    renderProjectFileCodeLink(
      text,
      activeRenderOptions,
      projectFileCodeLinkCache,
    ) ?? `<code>${escapeCodeWithLinks(text)}</code>`
  );
}

/** Fenced and indented blocks, linkified the same way inline code is. */
function renderCodeBlock(tokens: Token[], index: number): string {
  const token = tokens[index];
  if (!token) return "";
  const info = token.info ? token.info.trim().split(/\s+/)[0] : "";
  const language = info && /^[\w.+-]+$/.test(info) ? info : "";
  const open = language
    ? `<pre><code class="language-${escapeHtml(language)}">`
    : "<pre><code>";
  return `${open}${escapeCodeWithLinks(token.content)}</code></pre>\n`;
}

function renderImage(
  tokens: Token[],
  index: number,
  options: Parameters<RendererRule>[2],
  environment: Env | undefined,
  renderer: Renderer,
): string {
  const token = tokens[index];
  if (!token) return "";
  const href = String(token.attrGet("src") ?? "");
  const titleValue = token.attrGet("title");
  const title = titleValue === null ? undefined : String(titleValue);
  const text = renderer.renderInlineAsText(
    token.children ?? [],
    options,
    environment,
  );
  const siteSrc = siteRelativeReference(href, activeRenderOptions);
  if (siteSrc !== null) {
    const altAttr = text ? ` alt="${escapeHtml(text)}"` : ' alt=""';
    const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
    return `<img src="${escapeHtml(siteSrc)}"${altAttr}${titleAttr}>`;
  }
  const localPath = resolveLocalMarkdownHref(href, activeRenderOptions, {
    parentSegments: true,
  });
  if (localPath) {
    const resolvedImage = resolveLocalMarkdownImage(
      localPath,
      activeRenderOptions,
    );
    if (resolvedImage) {
      const { ext, reference } = resolvedImage;
      if (activeRenderOptions.inlineLocalImages && IMAGE_EXTENSIONS.has(ext)) {
        return renderDirectLocalImage(reference.filePath, text, title);
      }
      return renderLocalMediaLink(reference, text, ext);
    }
    return escapeHtml(text || getFileName(localPath.filePath));
  }

  const safeSrc = sanitizeUrl(href, ALLOWED_IMAGE_PROTOCOLS);
  if (!safeSrc) return escapeHtml(text);
  const altAttr = text ? ` alt="${escapeHtml(text)}"` : ' alt=""';
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
  return `<img src="${escapeHtml(safeSrc)}"${altAttr}${titleAttr}>`;
}

function parseQuartoIncludeTarget(line: string): string | null {
  const match =
    /^\{\{<\s*include\s+(?:"([^"]+)"|'([^']+)'|([^\s"'<>]+))\s*>\}\}$/.exec(
      line.trim(),
    );
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? null;
}

function tokenizeQuartoInclude(
  state: StateBlock,
  startLine: number,
  endLine: number,
  silent: boolean,
): boolean {
  if (
    !activeRenderOptions.quartoMarkdown ||
    state.parentType !== "root" ||
    (startLine > 0 && !state.isEmpty(startLine - 1)) ||
    (startLine + 1 < endLine && !state.isEmpty(startLine + 1))
  ) {
    return false;
  }

  const start = state.bMarks[startLine] ?? 0;
  const end = state.eMarks[startLine] ?? start;
  const source = state.src.slice(start, end);
  const target = parseQuartoIncludeTarget(source);
  if (!target) return false;
  if (silent) return true;

  const token = state.push("quarto_include", "", 0);
  token.block = true;
  token.content = target;
  token.info = source.trim();
  token.map = [startLine, startLine + 1];
  state.line = startLine + 1;
  return true;
}

function resolveQuartoIncludeTarget(target: string): LocalPathReference | null {
  const projectOptions = activeRenderOptions.projectFileLinks;
  if (
    projectOptions &&
    /^[\\/]/.test(target) &&
    !isWindowsDriveAbsolutePath(target)
  ) {
    const relativePath = target.replace(/^[\\/]+/, "");
    if (!relativePath) return null;
    const flavor = getProjectPathFlavor(projectOptions.projectPath);
    return {
      filePath: resolveProjectPath(
        projectOptions.projectPath,
        relativePath,
        flavor,
      ),
    };
  }
  return resolveLocalMarkdownHref(target, activeRenderOptions);
}

function renderQuartoInclude(tokens: Token[], index: number): string {
  const token = tokens[index];
  if (!token) return "";
  const target = token.content;
  const localPath = resolveQuartoIncludeTarget(target);
  if (!localPath) {
    return `<p><code>${escapeHtml(token.info)}</code></p>\n`;
  }

  const projectOptions = activeRenderOptions.projectFileLinks;
  const projectTarget = projectOptions
    ? resolveProjectFileCodeReference(
        formatLocalPathReference(localPath),
        projectOptions,
        activeRenderOptions,
        projectFileCodeLinkCache,
      )
    : null;
  const title = formatLocalPathReference(localPath);
  let open: string;
  if (projectOptions) {
    if (!projectTarget) {
      return `<p><code>${escapeHtml(token.info)}</code></p>\n`;
    }
    open = renderProjectFileLinkOpen(projectOptions, projectTarget, { title });
  } else {
    open = renderLocalFileLinkOpen(localPath, {
      renderMarkdown: isMarkdownExtension(getExtension(localPath.filePath)),
      title,
    });
  }
  return `<p>Include: ${open}<code>${escapeHtml(target)}</code></a></p>\n`;
}

function renderTableCellOpen(
  tokens: Token[],
  index: number,
  options: Parameters<RendererRule>[2],
  _environment: Env | undefined,
  renderer: Renderer,
): string {
  const token = tokens[index];
  if (!token) return "";
  const styleIndex = token.attrIndex("style");
  if (styleIndex >= 0 && token.attrs) {
    const style = String(token.attrs[styleIndex]?.[1] ?? "");
    const alignment = /^text-align:(left|center|right)$/.exec(style)?.[1];
    token.attrs.splice(styleIndex, 1);
    if (alignment) token.attrSet("align", alignment);
  }
  return renderer.renderToken(tokens, index, options);
}

const markdownRenderer = new MarkdownIt({
  breaks: false,
  html: true,
  linkify: true,
  typographer: false,
  xhtmlOut: false,
}).disable("strip_references");

installCodexDirectives(markdownRenderer, {
  options: () => activeRenderOptions,
  renderLocalFileLink,
});
installMarkdownCitations(markdownRenderer, () => activeRenderOptions);

markdownRenderer.use(markdownItKatex, {
  allowInlineWithSpace: false,
  delimiters: "all",
  logger: (): "ignore" => "ignore",
  // The plugin copies this table for each document render, so a \gdef
  // persists within one document but never reaches another.
  macros: paperKatexMacros(),
  mathFence: false,
  maxExpand: 1000,
  output: "html",
  throwOnError: false,
  transformer: storeKatexPlaceholder,
  trust: false,
});

function preserveEmptyMath(
  rendererRule: RendererRule,
  displayMode: boolean,
): RendererRule {
  return (tokens, index, options, environment, renderer) => {
    const token = tokens[index];
    if (!token) return "";
    const literalSource = token.meta?.[LITERAL_MATH_META];
    if (typeof literalSource === "string") {
      const literal = escapeHtml(literalSource);
      return displayMode ? `<p>${literal}</p>\n` : literal;
    }
    if (token.content.trim()) {
      const original = token.content;
      token.content = normalizeTexForKatex(original);
      try {
        const html = rendererRule(
          tokens,
          index,
          options,
          environment,
          renderer,
        );
        const last = katexBuffer.length - 1;
        katexBuffer[last] = attachTexSource(
          katexBuffer[last] ?? "",
          token.markup,
          original,
        );
        return html;
      } finally {
        token.content = original;
      }
    }

    const opening = token.markup || (displayMode ? "$$" : "$");
    const closing =
      opening === "\\[" ? "\\]" : opening === "\\(" ? "\\)" : opening;
    const literal = escapeHtml(`${opening}${closing}`);
    return displayMode ? `<p>${literal}</p>\n` : literal;
  };
}

const pluginMathInlineRenderer = markdownRenderer.renderer.rules.math_inline;
const pluginMathBlockRenderer = markdownRenderer.renderer.rules.math_block;
if (!pluginMathInlineRenderer || !pluginMathBlockRenderer) {
  throw new Error("@mdit/plugin-katex did not register its renderer rules");
}
markdownRenderer.renderer.rules.math_inline = preserveEmptyMath(
  pluginMathInlineRenderer,
  false,
);
markdownRenderer.renderer.rules.math_block = preserveEmptyMath(
  pluginMathBlockRenderer,
  true,
);

// Parse every link, including unsafe schemes, so the renderer can keep its
// readable label while dropping the unsafe destination.
markdownRenderer.validateLink = () => true;
markdownRenderer.block.ruler.before(
  "paragraph",
  "ya_quarto_include",
  tokenizeQuartoInclude,
);
installTableMathPipes(markdownRenderer);
markdownRenderer.core.ruler.after(
  "block",
  "ya_windows_drive_paths",
  repairWindowsDriveMarkdownDestinations,
);
markdownRenderer.core.ruler.after(
  "block",
  "ya_unclosed_math_blocks",
  preserveUnclosedMathBlocks,
);
markdownRenderer.core.ruler.after(
  "text_join",
  "ya_task_list_items",
  renderTaskListItems,
);
markdownRenderer.renderer.rules.text = (tokens, index) =>
  renderProseText(tokens[index]?.content ?? "");
markdownRenderer.renderer.rules.link_open = renderLinkOpen;
markdownRenderer.renderer.rules.link_close = renderLinkClose;
markdownRenderer.renderer.rules.code_inline = renderCodeInline;
markdownRenderer.renderer.rules.fence = renderCodeBlock;
markdownRenderer.renderer.rules.code_block = renderCodeBlock;
markdownRenderer.renderer.rules.image = renderImage;
markdownRenderer.renderer.rules.quarto_include = renderQuartoInclude;
markdownRenderer.renderer.rules.heading_open = renderHeadingOpen;
markdownRenderer.renderer.rules.th_open = renderTableCellOpen;
markdownRenderer.renderer.rules.td_open = renderTableCellOpen;

/**
 * Return a safe absolute URL for markdown links, or null for unsupported schemes.
 */
export function sanitizeUrl(
  url: string,
  allowedProtocols: ReadonlySet<string> = ALLOWED_LINK_PROTOCOLS,
): string | null {
  const trimmed = url.trim();
  if (!trimmed || /\p{C}/u.test(trimmed)) {
    return null;
  }

  const normalized = trimmed.replace(/\s+/g, "");
  if (!normalized) {
    return null;
  }

  try {
    const parsed = new URL(normalized);
    if (!allowedProtocols.has(parsed.protocol.toLowerCase())) {
      return null;
    }
  } catch {
    return null;
  }

  return normalized;
}

export interface MarkdownSourceSpan {
  endLine: number;
  level: number;
  nesting: -1 | 0 | 1;
  startLine: number;
  type: string;
}

/**
 * Parse Markdown into the block/source spans used by aligned projections.
 * Lines are one-based and inclusive; closing-only tokens have no source map
 * and are omitted.
 */
export function parseMarkdownSourceSpans(
  markdown: string,
): MarkdownSourceSpan[] {
  const tokens = markdownRenderer.parse(markdown, {});
  const spans: MarkdownSourceSpan[] = [];
  for (const token of tokens) {
    if (!token.map) continue;
    spans.push({
      endLine: token.map[1],
      level: token.level,
      nesting: token.nesting,
      startLine: token.map[0] + 1,
      type: token.type,
    });
  }
  return spans;
}

/**
 * Base heading slugs in document order, for rendering the text that follows
 * with `documentAnchors.precedingHeadingSlugs`.
 */
export function collectMarkdownHeadingSlugs(markdown: string): string[] {
  const tokens = markdownRenderer.parse(markdown, {});
  const slugs: string[] = [];
  tokens.forEach((token, index) => {
    if (token.type !== "heading_open") return;
    const base = headingSlugBaseAt(tokens, index);
    if (base) slugs.push(base);
  });
  return slugs;
}

/**
 * Render Markdown, including embedded HTML, through the shared sanitizer.
 */
export function renderSafeMarkdown(
  markdown: string,
  options: SafeMarkdownRenderOptions = {},
): string {
  activeRenderOptions = options;
  projectFileCodeLinkCache = new Map();
  katexBuffer = [];
  try {
    const environment: SafeMarkdownEnvironment = {};
    const documentAnchors = options.documentAnchors;
    if (documentAnchors) {
      const slugger = new HeadingSlugger();
      for (const base of documentAnchors.precedingHeadingSlugs ?? []) {
        slugger.slug(base);
      }
      environment[HEADING_SLUGGER] = slugger;
    }
    const html = markdownRenderer.render(markdown, environment);
    const sanitized = sanitizeHtml(
      html,
      documentAnchors ? DOCUMENT_SANITIZE_OPTIONS : MARKDOWN_SANITIZE_OPTIONS,
    );
    const substituted = sanitized.replace(
      /<span class="yepkatex-placeholder yepkatex-id-(\d+)"><\/span>/g,
      (_match, idxStr) => katexBuffer[Number(idxStr)] ?? "",
    );
    return substituted.trim();
  } finally {
    katexBuffer = [];
    projectFileCodeLinkCache = new Map();
    activeRenderOptions = {};
  }
}
