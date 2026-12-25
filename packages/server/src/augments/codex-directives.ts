import { posix, win32 } from "node:path";
import { buildProjectFileViewerHref } from "@yep-anywhere/shared";
import type MarkdownIt from "markdown-it";
import type {
  Env,
  RendererRule,
  StateBlock,
  StateInline,
  Token,
} from "markdown-it";
import { isHomeRelativePath } from "../utils/expandHomePath.js";
import {
  type AssistantDirective,
  parseAssistantDirectiveWithBudget,
  parseLegacyFileLineCitation,
  type QuoteEscaping,
  type ScanBudget,
} from "./codex-directive-syntax.js";
import {
  decodeMarkdownDestinationPath,
  isWindowsDriveAbsolutePath,
} from "./markdown-destination-path.js";
import { escapeHtml } from "./markdown-html-escaping.js";
import type { SafeMarkdownRenderOptions } from "./safe-markdown-options.js";

type Markdown = ReturnType<typeof MarkdownIt>;

interface DirectiveContext {
  options: () => SafeMarkdownRenderOptions;
  renderLocalFileLink: (
    reference: { filePath: string },
    labelHtml: string,
  ) => string;
}

interface FileCitation {
  path: string;
  label: "basename" | "written" | "project";
  lineStart?: number;
  lineEnd?: number;
  page?: string;
  sheet?: string;
  range?: string;
  titleDetails?: string[];
}

type Directive =
  | { kind: "literal"; text: string }
  | { kind: "file"; citation: FileCitation }
  | { kind: "followup"; label: string }
  | {
      kind: "card";
      title: string;
      body: string;
      priority?: string;
      citation: FileCitation;
    }
  | { kind: "git"; label: string; branch?: string; url?: string }
  | { kind: "visualize"; path: string; raw: string }
  | { kind: "template"; label: string }
  | { kind: "realtime" };

interface Destination {
  href: string;
  title: string;
  sharedProject?: { projectId: string; path: string; line?: number };
}

const VISUALIZE_OPEN = "\uE200visualize\uE202";
const NESTED_MARKDOWN = Symbol("codex-directive-markdown");
const HTML_VOID =
  /^(?:area|base|br|col|embed|hr|img|input|link|meta|param|source|track|wbr)$/i;
const URL_SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const INVALID_FILE_PATH = /[?#\p{C}]|:\d+$/u;

function basename(path: string): string {
  return (
    path
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .at(-1) || "File"
  );
}

function safeWebUrl(path: string): URL | null {
  if (!/^https?:\/\//i.test(path) || /[\s\p{C}]/u.test(path)) return null;
  try {
    const url = new URL(path);
    return url.username || url.password ? null : url;
  } catch {
    return null;
  }
}

function webLabel(url: URL): string {
  if (url.hostname === "docs.google.com") {
    const section = url.pathname.split("/")[1];
    if (section === "document") return "Google Docs";
    if (section === "spreadsheets") return "Google Sheets";
    if (section === "presentation") return "Google Slides";
  }
  return url.hostname.replace(/^www\./, "");
}

function positiveInteger(value: string | undefined): number | undefined {
  if (!value || !/^\d+$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 1 ? number : undefined;
}

function lineLabel(start: number, end?: number): string {
  return end !== undefined && end > start
    ? ":" + start + "-" + end
    : ":" + start;
}

function locator(citation: FileCitation): string {
  if (citation.lineStart !== undefined) {
    return lineLabel(citation.lineStart, citation.lineEnd);
  }
  if (citation.page) return " · p.\u00a0" + citation.page;
  if (citation.sheet || citation.range) {
    return " · " + [citation.sheet, citation.range].filter(Boolean).join("!");
  }
  return "";
}

function projectPath(path: string, root: string) {
  const windows = isWindowsDriveAbsolutePath(root) || root.includes("\\");
  if (!windows && isWindowsDriveAbsolutePath(path)) return null;
  const flavor = windows ? win32 : posix;
  const absolute = flavor.resolve(
    root,
    windows ? path : path.replaceAll("\\", "/"),
  );
  const relative = flavor.relative(root, absolute).replaceAll("\\", "/");
  if (
    !relative ||
    relative === ".." ||
    relative.startsWith("../") ||
    flavor.isAbsolute(relative)
  ) {
    return null;
  }
  return { absolute, relative };
}

/** A share names a file by project path at most, never by its host path. */
function fileLabel(
  citation: FileCitation,
  filename: string,
  share: boolean,
  relative: string | undefined,
): string {
  if (share) {
    return citation.label === "project" ? filename : (relative ?? filename);
  }
  if (citation.label === "basename") return filename;
  return citation.label === "project" && relative !== undefined
    ? relative
    : citation.path;
}

function sharedFileDestination(
  project: NonNullable<SafeMarkdownRenderOptions["projectFileLinks"]>,
  relative: string,
  lineStart: number | undefined,
  label: string,
): Destination | undefined {
  if (project.index?.knownFile(relative) !== true) return undefined;
  return {
    href: buildProjectFileViewerHref({
      projectId: project.projectId,
      filePath: relative,
      lineNumber: lineStart,
    }),
    title: label,
    sharedProject: {
      projectId: project.projectId,
      path: relative,
      line: lineStart,
    },
  };
}

function localFileDestination(
  { path, lineStart, titleDetails }: FileCitation,
  resolved: string | undefined,
  fileUrl: boolean,
): Destination | undefined {
  // Resolving parent segments can expose a filename with a locator suffix.
  if (!resolved || INVALID_FILE_PATH.test(resolved)) return undefined;
  return {
    href:
      resolved.replaceAll("%", "%25") +
      (lineStart === undefined ? "" : ":" + lineStart),
    title: [fileUrl ? path : resolved, ...(titleDetails ?? [])].join(" · "),
  };
}

function filePresentation(
  citation: FileCitation,
  options: SafeMarkdownRenderOptions,
) {
  const { path, lineStart } = citation;
  const position = locator(citation);
  const web = safeWebUrl(path);
  if (web) {
    return {
      label: (citation.label === "written" ? path : webLabel(web)) + position,
      destination: { href: path, title: path },
    };
  }

  const project = options.projectFileLinks;
  const share = project?.publicShare === true;
  const fileUrl = /^file:/i.test(path);
  const local = fileUrl
    ? decodeMarkdownDestinationPath(
        path,
        !INVALID_FILE_PATH.test(path) &&
          !!project &&
          (share || options.localFileBasePath === undefined),
      )
    : path;
  const drive = local !== null && isWindowsDriveAbsolutePath(local);
  const absolute = local !== null && (drive || local.startsWith("/"));
  const home = local !== null && isHomeRelativePath(local);
  const localPath =
    local !== null &&
    !/^[\\/]{2}/.test(local) &&
    (drive || !URL_SCHEME.test(local))
      ? local
      : null;
  const target =
    project && localPath && !home
      ? projectPath(localPath, project.projectPath)
      : null;
  const filename = basename(localPath ?? path);
  const label =
    fileLabel(citation, filename, share, target?.relative) + position;
  let destination: Destination | undefined;
  if (
    localPath &&
    localPath.trimEnd() === localPath &&
    !INVALID_FILE_PATH.test(localPath) &&
    !/[\\/]$/.test(localPath)
  ) {
    destination = share
      ? target
        ? sharedFileDestination(project, target.relative, lineStart, label)
        : undefined
      : localFileDestination(
          citation,
          absolute || home ? localPath : target?.absolute,
          fileUrl,
        );
  }
  return { label, destination };
}

function attribute(
  directive: AssistantDirective,
  key: string,
): string | undefined {
  const value = directive.attributes.get(key);
  return value?.trim() ? value : undefined;
}

function fileCitation(directive: AssistantDirective): Directive | null {
  const path = attribute(directive, "path");
  if (!path) return null;
  const lineStart = positiveInteger(attribute(directive, "line_range_start"));
  const lineEnd = positiveInteger(attribute(directive, "line_range_end"));
  return {
    kind: "file",
    citation: {
      path,
      label: "basename",
      lineStart,
      lineEnd,
      page: attribute(directive, "page_number"),
      sheet: attribute(directive, "sheet"),
      range: attribute(directive, "range"),
      titleDetails: [
        attribute(directive, "artifact_kind"),
        attribute(directive, "purpose"),
      ].filter((value) => value !== undefined),
    },
  };
}

function codeComment(directive: AssistantDirective): Directive | null {
  if (!directive.raw.startsWith("::")) return null;
  const title = attribute(directive, "title")?.trim();
  const body = attribute(directive, "body");
  const path = attribute(directive, "file");
  if (!title || !body || !path) return null;
  const titlePriority = /^\[P([0-3])\]\s*/i.exec(title);
  const priority =
    titlePriority?.[1] ??
    /^p?([0-3])$/i.exec(attribute(directive, "priority")?.trim() ?? "")?.[1];
  const lineStart = positiveInteger(attribute(directive, "start")) ?? 1;
  const lineEnd = Math.max(
    lineStart,
    positiveInteger(attribute(directive, "end")) ?? lineStart,
  );
  return {
    kind: "card",
    title: title.slice(titlePriority?.[0].length ?? 0) || title,
    body,
    priority,
    citation: { path, label: "project", lineStart, lineEnd },
  };
}

function gitReceipt(directive: AssistantDirective): Directive | null {
  if (!directive.raw.startsWith("::git-")) return null;
  if (directive.name === "git-stage")
    return { kind: "git", label: "Staged changes" };
  if (directive.name === "git-commit")
    return { kind: "git", label: "Committed changes" };
  const branch = attribute(directive, "branch");
  if (!branch) return null;
  if (directive.name === "git-create-branch")
    return { kind: "git", label: "Created branch", branch };
  if (directive.name === "git-push")
    return { kind: "git", label: "Pushed", branch };
  if (directive.name === "git-create-pr") {
    const draft = directive.attributes.get("isDraft") === "true";
    return {
      kind: "git",
      label: draft ? "Opened draft pull request" : "Opened pull request",
      branch,
      url: attribute(directive, "url"),
    };
  }
  return null;
}

function isHtmlFile(path: string): boolean {
  return (
    /\.html?$/i.test(path) && !/^[\\/]{2}/.test(path) && !/\p{C}/u.test(path)
  );
}

function isAbsoluteHtmlFile(path: string): boolean {
  return (
    isHtmlFile(path) &&
    (path.startsWith("/") || isWindowsDriveAbsolutePath(path))
  );
}

function standaloneHtmlFilename(path: string): boolean {
  return isHtmlFile(path) && !/[\\/]/.test(path) && !URL_SCHEME.test(path);
}

function inlineDirective(parsed: AssistantDirective): Directive {
  let directive: Directive | null = null;
  if (parsed.name === "codex-file-citation") directive = fileCitation(parsed);
  if (parsed.raw.startsWith(":codex-followup[") && parsed.label?.trim()) {
    directive = { kind: "followup", label: parsed.label.trim() };
  }
  if (parsed.raw.startsWith("::" + parsed.name)) {
    if (parsed.name.startsWith("git-")) directive = gitReceipt(parsed);
    if (parsed.name === "codex-inline-vis") {
      const path = attribute(parsed, "file");
      if (path) directive = { kind: "visualize", path, raw: parsed.raw };
    }
    if (parsed.name === "artifact-template") {
      const name =
        attribute(parsed, "display_name") ?? attribute(parsed, "skill_name");
      const label = [
        "Artifact template",
        name,
        attribute(parsed, "artifact_kind"),
      ]
        .filter(Boolean)
        .join(" · ");
      directive = { kind: "template", label };
    }
    if (
      parsed.name === "codex-realtime-inline" &&
      parsed.attributes.size === 0
    ) {
      directive = { kind: "realtime" };
    }
  }
  return directive ?? { kind: "literal", text: parsed.raw };
}

interface Candidate {
  directive: Directive;
  end: number;
}

interface InlineScan {
  next: number;
  from: number;
  parsed: Map<number, Candidate | null>;
  budgets: [ScanBudget, ScanBudget];
  html: string[];
  seenTokens: number;
}

function scanBudgets(length: number): [ScanBudget, ScanBudget] {
  return [{ remaining: 4 * length }, { remaining: 4 * length }];
}

function parseWithFallback(
  source: string,
  budgets: [ScanBudget, ScanBudget],
  onUnclosedQuote?: (end: number) => void,
): AssistantDirective | null {
  const literalFirst = /^:{1,3}codex-file-citation\{|^::git-/.test(source);
  const first: QuoteEscaping = literalFirst ? "literal" : "backslash";
  const parsed = parseAssistantDirectiveWithBudget(
    source,
    first,
    budgets[0],
    onUnclosedQuote,
  );
  if (parsed || source.startsWith("::git-")) return parsed;
  return parseAssistantDirectiveWithBudget(
    source,
    literalFirst ? "backslash" : "literal",
    budgets[1],
    onUnclosedQuote,
  );
}

function parseVisualize(source: string, start: number): Candidate | null {
  // A second marker terminates the search so repeated unfinished markers stay linear.
  const endMarker = /[^\uE200\uE201]*\uE201/y;
  endMarker.lastIndex = start + VISUALIZE_OPEN.length;
  if (!endMarker.test(source)) return null;
  try {
    const json: unknown = JSON.parse(
      source.slice(start + VISUALIZE_OPEN.length, endMarker.lastIndex - 1),
    );
    const path =
      json && typeof json === "object" && "path" in json
        ? json.path
        : undefined;
    if (typeof path === "string" && path.trim()) {
      return {
        directive: {
          kind: "visualize",
          path,
          raw: source.slice(start, endMarker.lastIndex),
        },
        end: endMarker.lastIndex,
      };
    }
  } catch {
    // Invalid JSON is provider text.
  }
  return null;
}

function parseCandidate(
  source: string,
  start: number,
  scan: InlineScan,
): Candidate | null {
  if (source[start] === ":") {
    if (source[start - 1] === ":") return null;
    let unclosedQuoteEnd = start;
    const parsed = parseWithFallback(
      source.slice(start),
      scan.budgets,
      (end) => {
        unclosedQuoteEnd = Math.max(unclosedQuoteEnd, start + end);
      },
    );
    if (parsed)
      return { directive: inlineDirective(parsed), end: start + parsed.end };
    if (unclosedQuoteEnd > start) {
      return {
        directive: {
          kind: "literal",
          text: source.slice(start, unclosedQuoteEnd),
        },
        end: unclosedQuoteEnd,
      };
    }
  } else if (source[start] === "【") {
    const legacy = parseLegacyFileLineCitation(source.slice(start));
    if (legacy) {
      return {
        directive: { kind: "file", citation: { ...legacy, label: "written" } },
        end: start + legacy.end,
      };
    }
  } else if (source.startsWith(VISUALIZE_OPEN, start)) {
    return parseVisualize(source, start);
  }
  return null;
}

function insideHtml(state: StateInline, scan: InlineScan): boolean {
  while (scan.seenTokens < state.tokens.length) {
    const token = state.tokens[scan.seenTokens++];
    if (token?.type !== "html_inline") continue;
    const tag = /^<(\/?)([a-z][\w-]*)(?=[\s/>])/i.exec(token.content);
    if (!tag) continue;
    const name = tag[2]!.toLowerCase();
    if (tag[1]) {
      if (scan.html.at(-1) === name) scan.html.pop();
    } else if (!token.content.endsWith("/>") && !HTML_VOID.test(name)) {
      scan.html.push(name);
    }
  }
  return scan.html.length > 0;
}

function installInlineRule(md: Markdown): void {
  const textRule = md.inline.ruler.getRules("")[0];
  if (!textRule) throw new Error("Missing Markdown inline text rule");
  const scans = new WeakMap<StateInline, InlineScan>();
  const candidateStart = /[^:【\uE200]*[:【\uE200]/y;
  md.inline.ruler.at("text", (state, silent) => {
    if (state.linkLevel > 0 || state.env[NESTED_MARKDOWN])
      return textRule(state, silent);

    let scan = scans.get(state);
    if (!scan) {
      scan = {
        next: -1,
        from: -1,
        parsed: new Map(),
        budgets: scanBudgets(state.src.length),
        html: [],
        seenTokens: 0,
      };
      scans.set(state, scan);
    }
    if (insideHtml(state, scan)) return textRule(state, silent);

    const start = state.pos;
    if (
      scan.from < 0 ||
      start < scan.from ||
      (scan.next >= 0 && start > scan.next)
    ) {
      candidateStart.lastIndex = start;
      scan.next = candidateStart.test(state.src)
        ? candidateStart.lastIndex - 1
        : -1;
      scan.from = start;
    }
    if (scan.next < 0 || scan.next >= state.posMax)
      return textRule(state, silent);
    const escaped =
      scan.next === start + 1 &&
      state.src[start] === "\\" &&
      state.src[scan.next] === ":";
    if (scan.next > start && !escaped) {
      const end = state.posMax;
      state.posMax = scan.next;
      try {
        return textRule(state, silent);
      } finally {
        state.posMax = end;
      }
    }
    let match = scan.parsed.get(scan.next);
    if (match === undefined) {
      match = parseCandidate(state.src, scan.next, scan);
      scan.parsed.set(scan.next, match);
    }
    if (!match) {
      const marker = state.src.charAt(scan.next);
      if (marker === ":") return textRule(state, silent);
      // Markdown's text rule would consume past the next bracket or private-use marker.
      if (!silent) state.pending += marker;
      state.pos++;
      return true;
    }

    // The outer web citation rule stops the text scan at its next marker.
    // A complete directive can own that marker inside a quoted attribute.
    if (!silent) {
      state.push("ya_directive", "", 0).meta = escaped
        ? { kind: "literal", text: state.src.slice(scan.next, match.end) }
        : match.directive;
    }
    state.pos = match.end;
    return true;
  });
}

function installBlockRule(md: Markdown): void {
  const matches = new WeakMap<StateBlock, Map<number, Candidate | null>>();
  md.block.ruler.before(
    "lheading",
    "ya_codex_directive",
    (state, line, _endLine, silent) => {
      if (state.sCount[line]! - state.blkIndent >= 4) return false;
      const start = state.bMarks[line]! + state.tShift[line]!;
      if (
        !/^:{2,3}code-comment\{|^::codex-realtime-inline\{/.test(
          state.src.slice(start, start + 26),
        )
      )
        return false;
      const end = state.eMarks[line]!;
      let lines = matches.get(state);
      if (!lines) {
        lines = new Map();
        matches.set(state, lines);
      }
      let match = lines.get(start);
      if (match === undefined) {
        const source = state.src.slice(start, end);
        const parsed = parseWithFallback(source, scanBudgets(source.length));
        const directive =
          parsed?.name === "code-comment"
            ? codeComment(parsed)
            : parsed && inlineDirective(parsed);
        match =
          parsed &&
          directive &&
          (directive.kind === "card" ||
            (directive.kind === "realtime" && !source.slice(parsed.end).trim()))
            ? { directive, end: start + parsed.end }
            : null;
        lines.set(start, match);
      }
      if (!match) return false;
      if (silent) return true;

      const token = state.push("ya_directive", "", 0);
      token.meta = match.directive;
      token.map = [line, line + 1];
      const trailing = state.src.slice(match.end, end);
      if (trailing.trim()) {
        const inline = state.push("inline", "", 0);
        inline.content = trailing;
        inline.children = [];
      }
      state.line = line + 1;
      return true;
    },
    { alt: ["paragraph", "reference", "blockquote", "list"] },
  );
}

function fragmentTokens(
  md: Markdown,
  text: string,
  env: Env | undefined,
  followup: boolean,
): Token[] {
  const tokens: Token[] = [];
  const state = new md.inline.State(
    text,
    md,
    { ...env, [NESTED_MARKDOWN]: true },
    tokens,
  );
  if (followup) state.linkLevel++;
  md.inline.tokenize(state);
  for (const rule of md.inline.ruler2.getRules("")) rule(state);
  // These fragments bypass the core pass that joins decoded entities and escapes.
  for (const token of tokens) {
    if (token.type === "text_special") token.type = "text";
  }
  if (!followup) return tokens;
  // Inline link rules can still emit tokens during explicit-link parsing.
  return tokens.filter((token) => {
    if (token.type === "code_inline") token.type = "ya_directive_code";
    if (token.type === "html_inline") token.type = "text";
    if (token.type === "image") {
      token.type = "text";
      token.content = md.renderer.renderInlineAsText(
        token.children ?? [],
        md.options,
        env,
      );
    }
    return (
      token.type !== "link_open" &&
      token.type !== "link_close" &&
      token.type !== "ya_citation"
    );
  });
}

export function installCodexDirectives(
  md: Markdown,
  ctx: DirectiveContext,
): void {
  installInlineRule(md);
  installBlockRule(md);
  const { Token } = new md.inline.State("", md, {}, []);
  md.renderer.rules.ya_directive_code = (tokens, index) =>
    "<code>" + escapeHtml(tokens[index]!.content) + "</code>";
  const render: RendererRule = (tokens, index, options, env, renderer) => {
    const directive = tokens[index]!.meta as Directive;
    const settings = ctx.options();

    function link(labelHtml: string, destination?: Destination): string {
      if (!destination) return labelHtml;
      const open = new Token("link_open", "a", 1);
      const close = new Token("link_close", "a", -1);
      const pair = [open, close];
      open.attrSet("href", destination.href);
      open.attrSet("title", destination.title);
      if (destination.sharedProject) {
        // The public route is already resolved from the share's membership
        // index. The local renderer would turn project media into host URLs.
        const { projectId, path, line } = destination.sharedProject;
        open.attrSet("data-ya-resource", "project-file");
        open.attrSet("data-ya-project-id", projectId);
        open.attrSet("data-ya-path", path);
        if (line !== undefined) open.attrSet("data-ya-line", String(line));
        return (
          renderer.renderToken(pair, 0, options) +
          labelHtml +
          renderer.renderToken(pair, 1, options)
        );
      }
      return (
        renderer.rules.link_open!(pair, 0, options, env, renderer) +
        labelHtml +
        renderer.rules.link_close!(pair, 1, options, env, renderer)
      );
    }

    function file(citation: FileCitation): string {
      const { label, destination } = filePresentation(citation, settings);
      return link(escapeHtml(label), destination);
    }

    function fragment(text: string, followup: boolean): string {
      return renderer.renderInline(
        fragmentTokens(md, text, env, followup),
        options,
        env,
      );
    }

    switch (directive.kind) {
      case "literal":
        return escapeHtml(directive.text);
      case "file":
        return `<span class="ya-directive-chip">${file(directive.citation)}</span>`;
      case "followup":
        return `<span class="ya-directive-followup">${fragment(directive.label, true)}</span>`;
      case "card": {
        const priority = directive.priority;
        const badge =
          priority === undefined
            ? ""
            : `<span class="ya-directive-badge ya-directive-badge--p${priority}">P${priority}</span>`;
        return (
          '<span class="ya-directive-card"><span class="ya-directive-card__head">' +
          `${badge}<strong>${escapeHtml(directive.title)}</strong>` +
          `<span class="ya-directive-card__location">${file(directive.citation)}</span></span>` +
          `<span class="ya-directive-card__body">${fragment(directive.body, false)}</span></span>`
        );
      }
      case "git": {
        const label = escapeHtml(directive.label);
        const url = directive.url;
        const receipt =
          url && safeWebUrl(url)
            ? link(label, { href: url, title: url })
            : label;
        const branch = directive.branch
          ? ` <code>${escapeHtml(directive.branch)}</code>`
          : "";
        return `<span class="ya-directive-chip ya-directive-chip--git">${receipt}${branch}</span>`;
      }
      case "visualize": {
        const { path, raw } = directive;
        const label = escapeHtml(basename(path));
        if (
          settings.projectFileLinks?.publicShare ||
          standaloneHtmlFilename(path)
        ) {
          return `<span class="ya-directive-chip">Visualization · ${label}</span>`;
        }
        return isAbsoluteHtmlFile(path)
          ? ctx.renderLocalFileLink({ filePath: path }, label)
          : escapeHtml(raw);
      }
      case "template":
        return `<span class="ya-directive-chip">${escapeHtml(directive.label)}</span>`;
      case "realtime":
        return "";
    }
  };
  md.renderer.rules.ya_directive = render;
}
