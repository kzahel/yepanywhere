import {
  type FileOwnerProject,
  fromUrlProjectId,
  isUrlProjectId,
  parseLocalResourceHref,
  parseLocalResourceLink,
  splitTrailingCitedPosition,
} from "@yep-anywhere/shared";
import {
  projectFileLink,
  type ProjectFileLinks,
} from "@yep-anywhere/shared/project-service";
import type { MarkdownSelectionSnippet } from "./markdownSelectionSnippet";
import {
  getProjectRelativePath,
  isAbsoluteLikePath,
  isHomeRelativePath,
} from "./text";

export interface CopyProjectFile {
  projectId: string;
  path: string;
  localPath: string;
  fragment: string;
}

interface CopyReference {
  start: number;
  end: number;
  file: CopyProjectFile;
  label?: string;
}

export interface PublicMarkdownCopy {
  source: string;
  references: CopyReference[];
  /** Host paths in no project by spelling, which the server may still place. */
  unowned: string[];
}

export function copyFileKey(file: CopyProjectFile): string {
  return JSON.stringify([file.projectId, file.path]);
}

/** The deepest registered project root containing an absolute path. */
export function owningProject<T extends { path: string }>(
  path: string,
  projects: Iterable<T>,
): T | undefined {
  if (!isAbsoluteLikePath(path)) return undefined;
  let owner: T | undefined;
  for (const project of projects)
    if (
      (!owner || project.path.length > owner.path.length) &&
      getProjectRelativePath(path, project.path) !== null
    )
      owner = project;
  return owner;
}

type SourceProject = { id: string; path: string };

/** What the paths of one copy resolve against. */
interface CopyScope {
  projects: readonly SourceProject[];
  currentHref: string;
  owners?: ReadonlyMap<string, FileOwnerProject | null>;
  unowned: Set<string>;
}

/** A path as cited, before a project is found for it. */
interface CitedPath {
  path: string;
  fragment: string;
  projectId?: string;
}

/** One snippet's rendered names for files; null marks an ambiguous one. */
type FileAliases = Map<string, CopyProjectFile | null>;

/** A place in the Markdown that may name a file. */
interface PathToken {
  /** The path or URL written there. */
  text: string;
  start: number;
  end: number;
  /** Link text for a bare path or inline code; a destination has its own. */
  label?: string;
  destination: boolean;
}

/** Only our viewer routes and loopback viewer links describe this source. */
function viewerUrl(href: string, currentHref: string): URL | null {
  try {
    const url = new URL(href, currentHref);
    if (url.searchParams.has("rev")) return null;
    return url.origin === new URL(currentHref).origin ||
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.hostname.endsWith(".localhost")
      ? url
      : null;
  } catch {
    return null;
  }
}

function lineFragment(lineNumber: number, lineEnd?: number): string {
  return `L${lineNumber}${lineEnd ? `-L${lineEnd}` : ""}`;
}

/** Split a path as written into the file, its fragment and its citation. */
function parseWrittenPath(
  value: string,
  projectId: string | undefined,
  destination: boolean,
): CitedPath | null {
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return null;
  let path = value;
  let fragment = "";
  const hash = path.indexOf("#");
  if (hash >= 0) {
    fragment = path.slice(hash + 1);
    path = path.slice(0, hash);
  }
  const cited = splitTrailingCitedPosition(path);
  if (cited) {
    path = cited.path;
    fragment ||= lineFragment(
      cited.position.lineNumber,
      cited.position.lineEnd,
    );
  }
  if (destination) {
    try {
      path = decodeURIComponent(path);
    } catch {
      return null;
    }
  }
  return { path, fragment, projectId };
}

/** Read a viewer URL or a written path. */
function parseCitedPath(
  value: string,
  projectId: string | undefined,
  destination: boolean,
  currentHref: string,
): CitedPath | null {
  if (/^(?:https?:)?\/\//i.test(value) && !viewerUrl(value, currentHref))
    return null;
  const local = parseLocalResourceHref(value, { currentHref });
  if (!local) return parseWrittenPath(value, projectId, destination);
  const url = new URL(value, currentHref);
  if (url.searchParams.has("rev")) return null;
  let fragment = url.hash.slice(1);
  if (local.lineNumber && !fragment)
    fragment = lineFragment(local.lineNumber, local.lineEnd);
  return {
    path: local.path,
    fragment,
    projectId: local.projectId ?? projectId,
  };
}

/** Place a host path no registered root contains, by the server's answer. */
function placeHostPath(
  { path, fragment }: CitedPath,
  { owners, unowned }: CopyScope,
): CopyProjectFile | null {
  const owner = owners?.get(path);
  if (!owner?.relativePath) {
    if (!owners?.has(path)) unowned.add(path);
    return null;
  }
  return {
    projectId: owner.projectId,
    path: owner.relativePath,
    localPath: path,
    fragment,
  };
}

function placeCitedPath(
  cited: CitedPath,
  scope: CopyScope,
): CopyProjectFile | null {
  const { path, fragment, projectId } = cited;
  let project: SourceProject | undefined = owningProject(path, scope.projects);
  if (!project && (isAbsoluteLikePath(path) || isHomeRelativePath(path)))
    return placeHostPath(cited, scope);
  if (!project && projectId && isUrlProjectId(projectId))
    project = { id: projectId, path: fromUrlProjectId(projectId) };
  if (!project) return null;
  const relative = isAbsoluteLikePath(path)
    ? getProjectRelativePath(path, project.path)
    : path.replace(/^\.\//, "");
  if (
    !relative ||
    relative.split("/").some((part) => !part || part === "." || part === "..")
  )
    return null;
  return {
    projectId: project.id,
    path: relative,
    localPath: `${project.path}/${relative}`,
    fragment,
  };
}

function resolveCitedFile(
  value: string,
  projectId: string | undefined,
  destination: boolean,
  scope: CopyScope,
): CopyProjectFile | null {
  const cited = parseCitedPath(
    value,
    projectId,
    destination,
    scope.currentHref,
  );
  return cited && placeCitedPath(cited, scope);
}

function rememberAlias(
  aliases: FileAliases,
  alias: string,
  file: CopyProjectFile,
): void {
  const previous = aliases.get(alias);
  aliases.set(
    alias,
    aliases.has(alias) &&
      (!previous ||
        copyFileKey(previous) !== copyFileKey(file) ||
        previous.fragment !== file.fragment)
      ? null
      : file,
  );
}

/** The file one rendered link opens, when it opens one of ours. */
function resolveRenderedAnchor(
  anchor: HTMLAnchorElement,
  href: string,
  scope: CopyScope,
): CopyProjectFile | null {
  const { currentHref } = scope;
  if (!viewerUrl(href, currentHref)) return null;
  const resource = parseLocalResourceLink(
    {
      href,
      attributes: Object.fromEntries(
        Array.from(anchor.attributes, (attr) => [attr.name, attr.value]),
      ),
    },
    { currentHref },
  );
  const file = resolveCitedFile(
    resource ? resource.path : href,
    resource?.projectId,
    false,
    scope,
  );
  if (!file) return null;
  file.fragment ||= new URL(href, currentHref).hash.slice(1);
  if (resource?.lineNumber && !file.fragment)
    file.fragment = lineFragment(resource.lineNumber, resource.lineEnd);
  return file;
}

/** What a snippet's rendered links call the files they open. */
function collectRenderedAliases(
  sourceElement: MarkdownSelectionSnippet["sourceElement"],
  scope: CopyScope,
): FileAliases {
  const aliases: FileAliases = new Map();
  for (const anchor of sourceElement.querySelectorAll<HTMLAnchorElement>(
    "a[href]",
  )) {
    const href = anchor.getAttribute("href")!;
    const file = resolveRenderedAnchor(anchor, href, scope);
    if (!file) continue;
    rememberAlias(aliases, href, file);
    rememberAlias(aliases, file.localPath, { ...file, fragment: "" });
    rememberAlias(aliases, file.path, { ...file, fragment: "" });
    const label = anchor.textContent?.trim();
    if (label && /[/\\.]|^~/.test(label)) rememberAlias(aliases, label, file);
  }
  return aliases;
}

// Fences, inline code, links and bare paths are consumed once, in source order.
const PATH_TOKENS =
  /(^(?:[ \t]*>[ \t]*)*[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^(?:[ \t]*>[ \t]*)*[ \t]*\2[^\n]*(?:\n|$)|(?![\s\S])))|(!?\[(?:\\.|[^\]\\\n]|\[[^\]\n]*\])*\]\(\s*(?:<[^>\n]+>|(?:\\.|[^\s()\\]|\([^()\n]*\))+)(?:\s+["'][^\n]*?["'])?\s*\))|(`+)([^`\n]+)\4|^(?: {0,3}> ?)*(?: {4}|\t)[^\n]*(?:\n|$)|^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(?:<[^>\n]+>|(?:\\.|[^\s()\\]|\([^()\n]*\))+)(?:[ \t]+["'][^\n]*?["'])?|(?:~\/|\/(?!\/)|[A-Za-z]:[\\/])[^\s<>`"']+|[^\s<>`"'()[\]]+\/[^ \s<>`"'()[\]]+/gm;

function linkDestinationToken(
  link: string,
  linkStart: number,
  definition: boolean,
): PathToken | null {
  if (link.startsWith("!")) return null;
  const boundary =
    (definition ? link.indexOf("]:") : link.lastIndexOf("](")) + 2;
  const destination = /^\s*(<[^>]+>|(?:\\.|[^\s()\\]|\([^()]*\))+)/.exec(
    link.slice(boundary),
  );
  if (!destination) return null;
  const raw = destination[1]!;
  const start = linkStart + boundary + destination[0].length - raw.length;
  const target = raw.startsWith("<") ? raw.slice(1, -1) : raw;
  return {
    text: target.replace(/\\([\\()[\]])/g, "$1"),
    start,
    end: start + raw.length,
    destination: true,
  };
}

/** A bare path without the prose punctuation and closers that follow it. */
function barePathToken(match: string, start: number): PathToken {
  let text = match.replace(/[.,;:!?]+$/, "");
  for (const [open, close] of [
    ["(", ")"],
    ["[", "]"],
    ["{", "}"],
  ] as const) {
    while (
      text.endsWith(close) &&
      text.split(close).length > text.split(open).length
    )
      text = text.slice(0, -1);
  }
  return {
    text,
    start,
    end: start + text.length,
    label: text,
    destination: false,
  };
}

function readPathToken(
  match: RegExpExecArray,
  aliases: FileAliases,
): PathToken | null {
  const [whole, fence, , link, codeMark, code] = match;
  const start = match.index;
  if (fence || /^(?: {0,3}> ?)*(?: {4}|\t)/.test(whole)) return null;
  const definition = /^[ \t]*\[[^\]\n]+\]:/.test(whole);
  if (link || definition) return linkDestinationToken(whole, start, definition);
  if (!codeMark) return barePathToken(whole, start);
  const text = code!;
  return aliases.has(text) ||
    isAbsoluteLikePath(text) ||
    isHomeRelativePath(text)
    ? {
        text,
        start,
        end: start + whole.length,
        label: whole,
        destination: false,
      }
    : null;
}

/**
 * Recover project paths from both rendered autolinks and authored viewer URLs.
 * `owners` holds server answers for earlier `unowned` paths: only the server
 * can follow a symlinked project root or `~`.
 */
export function preparePublicMarkdownCopy(
  snippets: readonly MarkdownSelectionSnippet[],
  projects: readonly SourceProject[],
  currentHref: string,
  owners?: ReadonlyMap<string, FileOwnerProject | null>,
): PublicMarkdownCopy {
  const references: CopyReference[] = [];
  const scope: CopyScope = {
    projects,
    currentHref,
    owners,
    unowned: new Set(),
  };
  let source = "";
  for (const { markdown, sourceElement, sourceLocation } of snippets) {
    if (source) source += "\n\n";
    const offset = source.length;
    source += markdown;
    const aliases = collectRenderedAliases(sourceElement, scope);
    for (const match of markdown.matchAll(PATH_TOKENS)) {
      const token = readPathToken(match, aliases);
      if (!token) continue;
      const { text, start, end, label, destination } = token;
      const alias = aliases.get(text);
      if (alias === null) continue;
      const file =
        alias ??
        resolveCitedFile(text, sourceLocation?.projectId, destination, scope);
      if (file)
        references.push({
          start: offset + start,
          end: offset + end,
          file,
          label,
        });
    }
  }
  return { source, references, unowned: [...scope.unowned] };
}

export function renderPublicMarkdownCopy(
  copy: PublicMarkdownCopy,
  apps: ReadonlyMap<string, ProjectFileLinks>,
  shares: ReadonlyMap<string, string> = new Map(),
): { markdown: string; unresolved: CopyProjectFile[]; appProjects: string[] } {
  const unresolved = new Map<string, CopyProjectFile>();
  const appProjects = new Set<string>();
  let markdown = "";
  let cursor = 0;
  for (const reference of copy.references) {
    const { file } = reference;
    const mapping = apps.get(file.projectId);
    const appUrl =
      mapping && projectFileLink(mapping, file.path, file.fragment);
    let url = appUrl || shares.get(copyFileKey(file));
    if (appUrl) appProjects.add(file.projectId);
    if (url && !appUrl && file.fragment) {
      const parsed = new URL(url);
      const position = /^L(\d+)(?:-L(\d+))?$/.exec(file.fragment);
      if (position) {
        parsed.searchParams.set("line", position[1]!);
        if (position[2]) parsed.searchParams.set("lineEnd", position[2]);
      }
      url = parsed.href;
    }
    if (!url) unresolved.set(copyFileKey(file), file);
    const destination =
      url ?? `${file.localPath}${file.fragment ? `#${file.fragment}` : ""}`;
    const replacement =
      reference.label !== undefined
        ? url
          ? `[${reference.label}](<${destination}>)`
          : reference.label
        : `<${destination}>`;
    markdown += copy.source.slice(cursor, reference.start) + replacement;
    cursor = reference.end;
  }
  return {
    markdown: markdown + copy.source.slice(cursor),
    unresolved: [...unresolved.values()],
    appProjects: [...appProjects],
  };
}
