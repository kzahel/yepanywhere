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
import type { MarkdownSelectionSnippet } from "./markdownSelectionCopy";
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

/**
 * Recover project paths from both rendered autolinks and authored viewer URLs.
 * `owners` holds server answers for earlier `unowned` paths: only the server
 * can follow a symlinked project root or `~`.
 */
export function preparePublicMarkdownCopy(
  snippets: readonly MarkdownSelectionSnippet[],
  projects: readonly { id: string; path: string }[],
  currentHref: string,
  owners?: ReadonlyMap<string, FileOwnerProject | null>,
): PublicMarkdownCopy {
  const references: CopyReference[] = [];
  const unowned = new Set<string>();
  const viewerUrl = (href: string): URL | null => {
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
  };
  let source = "";
  for (const snippet of snippets) {
    if (source) source += "\n\n";
    const offset = source.length;
    source += snippet.markdown;
    const known = new Map<string, CopyProjectFile | null>();
    const remember = (alias: string, file: CopyProjectFile) => {
      const previous = known.get(alias);
      known.set(
        alias,
        known.has(alias) &&
          (!previous ||
            copyFileKey(previous) !== copyFileKey(file) ||
            previous.fragment !== file.fragment)
          ? null
          : file,
      );
    };
    const resolve = (
      value: string,
      projectId?: string,
      destination = false,
    ): CopyProjectFile | null => {
      let path = value;
      let fragment = "";
      // Only our viewer routes and loopback viewer links describe this source.
      if (/^(?:https?:)?\/\//i.test(value)) {
        if (!viewerUrl(value)) return null;
      }
      const local = parseLocalResourceHref(value, { currentHref });
      if (local) {
        if (new URL(value, currentHref).searchParams.has("rev")) return null;
        fragment = new URL(value, currentHref).hash.slice(1);
        path = local.path;
        projectId = local.projectId ?? projectId;
        if (local.lineNumber && !fragment)
          fragment = `L${local.lineNumber}${local.lineEnd ? `-L${local.lineEnd}` : ""}`;
      } else {
        if (/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return null;
        const hash = path.indexOf("#");
        if (hash >= 0) {
          fragment = path.slice(hash + 1);
          path = path.slice(0, hash);
        }
        const cited = splitTrailingCitedPosition(path);
        if (cited) {
          path = cited.path;
          fragment ||= `L${cited.position.lineNumber}${cited.position.lineEnd ? `-L${cited.position.lineEnd}` : ""}`;
        }
        if (destination) {
          try {
            path = decodeURIComponent(path);
          } catch {
            return null;
          }
        }
      }
      let project: { id: string; path: string } | undefined = owningProject(
        path,
        projects,
      );
      const hostPath = isAbsoluteLikePath(path) || isHomeRelativePath(path);
      if (!project && hostPath) {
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
      if (!project && projectId && isUrlProjectId(projectId)) {
        project = { id: projectId, path: fromUrlProjectId(projectId) };
      }
      if (!project) return null;
      const relative = isAbsoluteLikePath(path)
        ? getProjectRelativePath(path, project.path)
        : path.replace(/^\.\//, "");
      if (
        !relative ||
        relative
          .split("/")
          .some((part) => !part || part === "." || part === "..")
      )
        return null;
      return {
        projectId: project.id,
        path: relative,
        localPath: `${project.path}/${relative}`,
        fragment,
      };
    };
    for (const anchor of snippet.sourceElement.querySelectorAll<HTMLAnchorElement>(
      "a[href]",
    )) {
      const href = anchor.getAttribute("href")!;
      if (!viewerUrl(href)) continue;
      const resource = parseLocalResourceLink(
        {
          href,
          attributes: Object.fromEntries(
            Array.from(anchor.attributes, (attr) => [attr.name, attr.value]),
          ),
        },
        { currentHref },
      );
      const file = resource
        ? resolve(resource.path, resource.projectId)
        : resolve(href);
      if (!file) continue;
      file.fragment ||= new URL(href, currentHref).hash.slice(1);
      const position = resource?.lineNumber;
      if (position && !file.fragment)
        file.fragment = `L${position}${resource?.lineEnd ? `-L${resource.lineEnd}` : ""}`;
      remember(href, file);
      remember(file.localPath, { ...file, fragment: "" });
      remember(file.path, { ...file, fragment: "" });
      const label = anchor.textContent?.trim();
      if (label && /[/\\.]|^~/.test(label)) remember(label, file);
    }
    const markdown = snippet.markdown;
    // Fences, inline code, links and bare paths are consumed once, in source order.
    const tokens =
      /(^(?:[ \t]*>[ \t]*)*[ \t]*(?:(?:[-+*]|\d+[.)])[ \t]+)?(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^(?:[ \t]*>[ \t]*)*[ \t]*\2[^\n]*(?:\n|$)|(?![\s\S])))|(!?\[(?:\\.|[^\]\\\n]|\[[^\]\n]*\])*\]\(\s*(?:<[^>\n]+>|(?:\\.|[^\s()\\]|\([^()\n]*\))+)(?:\s+["'][^\n]*?["'])?\s*\))|(`+)([^`\n]+)\4|^(?: {0,3}> ?)*(?: {4}|\t)[^\n]*(?:\n|$)|^[ \t]{0,3}\[[^\]\n]+\]:[ \t]*(?:<[^>\n]+>|(?:\\.|[^\s()\\]|\([^()\n]*\))+)(?:[ \t]+["'][^\n]*?["'])?|(?:~\/|\/(?!\/)|[A-Za-z]:[\\/])[^\s<>`"']+|[^\s<>`"'()[\]]+\/[^ \s<>`"'()[\]]+/gm;
    for (const match of markdown.matchAll(tokens)) {
      if (match[1] || /^(?: {0,3}> ?)*(?: {4}|\t)/.test(match[0])) continue;
      let text = match[0];
      let label: string | undefined;
      let start = match.index;
      let end = start + text.length;
      const definition = /^[ \t]*\[[^\]\n]+\]:/.test(text);
      if (match[3] || definition) {
        if (text.startsWith("!")) continue;
        const boundary = definition
          ? text.indexOf("]:")
          : text.lastIndexOf("](");
        const destination = /^\s*(<[^>]+>|(?:\\.|[^\s()\\]|\([^()]*\))+)/.exec(
          text.slice(boundary + 2),
        );
        if (!destination) continue;
        const raw = destination[1]!;
        const leading = destination[0].length - raw.length;
        start += boundary + 2 + leading;
        end = start + raw.length;
        text = raw.startsWith("<") ? raw.slice(1, -1) : raw;
        text = text.replace(/\\([\\()[\]])/g, "$1");
      } else if (match[4]) {
        text = match[5]!;
        if (
          !known.has(text) &&
          !isAbsoluteLikePath(text) &&
          !isHomeRelativePath(text)
        )
          continue;
        label = match[0];
      } else {
        text = text.replace(/[.,;:!?]+$/, "");
        for (const [open, close] of [
          ["(", ")"],
          ["[", "]"],
          ["{", "}"],
        ]) {
          while (
            text.endsWith(close!) &&
            text.split(close!).length > text.split(open!).length
          )
            text = text.slice(0, -1);
        }
        end = start + text.length;
        label = text;
      }
      if (known.has(text) && !known.get(text)) continue;
      const file =
        known.get(text) ??
        resolve(
          text,
          snippet.sourceLocation?.projectId,
          !!match[3] || definition,
        );
      if (file)
        references.push({
          start: offset + start,
          end: offset + end,
          file,
          label,
        });
    }
  }
  return { source, references, unowned: [...unowned] };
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
