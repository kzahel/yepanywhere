/**
 * The files a share viewer can open from what a transcript shows: rendered
 * links and media, linked command and prompt text, attachments, and the file a
 * tool row names. A path that only occurs in text is not one of them.
 *
 * Expects a session already projected for the viewer and rendered by
 * `augmentPublicShareMessages`.
 */
import {
  type AppContentBlock,
  type AppMessage,
  type AppSession,
  parseLocalResourceLink,
  type ToolDisplayAction,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import { parseTaskNotification } from "@yep-anywhere/shared/transcript/parseTaskNotification";
import { rawPatchHeaderPath } from "@yep-anywhere/shared/transcript/rawPatchPaths";

type Fields = Record<string, unknown>;

/** Tools whose rows link the file their input names. */
const FILE_TOOLS: ReadonlySet<string> = new Set([
  "edit",
  "grep",
  "imageview",
  "read",
  "viewimage",
  "write",
]);

const RENDERED_HTML_FIELDS = [
  "_html",
  "_renderedHtml",
  "_renderedMarkdownHtml",
] as const;

const UPLOADS_HEADING =
  /\n\nUser uploaded files(?: in \.attachments)?:\n([\s\S]*)$/;
const UPLOAD_LINK =
  /^- \[.+?\]\((?:<(.+?)>|(.+?))\) \([^,]+, [^,()]+(?:, \d+x\d+)?\)$/;
const LEGACY_UPLOAD = /^- .+? \([^,]+, [^)]+\): (.+)$/;

/** Markdown code, which holds no links, or one link with its destination. */
const PROMPT_LINK =
  /^```[^\n]*\n[\s\S]*?(?:^```[^\n]*|$(?![\s\S]))|^~~~[^\n]*\n[\s\S]*?(?:^~~~[^\n]*|$(?![\s\S]))|`+[^`\n]*`+|(?<!\\)!?\[[^\]\n]*\]\((?:<([^>\n]+)>|([^\s)]+))\)/gm;

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function unescapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&quot;", '"')
    .replaceAll("&#039;", "'")
    .replaceAll("&#39;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** The local file an application URL opens, or null for any other URL. */
export function localAppUrlFilePath(
  href: string,
  projectId: UrlProjectId,
): string | null {
  let url: URL;
  try {
    url = new URL(href, "http://share.local");
  } catch {
    return null;
  }
  if (url.origin !== "http://share.local") return null;
  const project =
    /^\/projects\/([^/]+)\/file$/.exec(url.pathname) ??
    /^\/api\/projects\/([^/]+)\/files\/raw$/.exec(url.pathname);
  if (project) {
    if (project[1] !== encodeURIComponent(projectId)) return null;
  } else if (
    url.pathname !== "/api/local-file" &&
    url.pathname !== "/api/local-image"
  ) {
    return null;
  }
  return url.searchParams.get("path");
}

class VisibleFiles {
  readonly paths = new Set<string>();

  constructor(private readonly projectId: UrlProjectId) {}

  addPath(value: unknown): void {
    if (typeof value === "string" && value.trim()) this.paths.add(value.trim());
  }

  addRendered(source: Fields): void {
    for (const field of RENDERED_HTML_FIELDS) {
      const html = source[field];
      if (typeof html === "string") this.addHtml(html);
    }
  }

  /** The renderer quotes every attribute and escapes its value. */
  private addHtml(html: string): void {
    for (const [tag] of html.matchAll(/<[a-z][^>]*>/gi)) {
      if (tag.includes('data-ya-private-project-file-link="true"')) continue;
      for (const [, name, value] of tag.matchAll(
        /\s(href|src|data-ya-path|data-media-path)="([^"]*)"/gi,
      )) {
        const text = unescapeHtmlAttribute(value ?? "");
        this.addPath(
          name?.startsWith("data-")
            ? text
            : localAppUrlFilePath(text, this.projectId),
        );
      }
    }
  }

  addPathLinks(links: unknown): void {
    if (!Array.isArray(links)) return;
    for (const link of links) if (isFields(link)) this.addPath(link.filePath);
  }

  addUserText(text: string): void {
    const uploads = UPLOADS_HEADING.exec(text);
    for (const line of uploads?.[1]?.split("\n") ?? []) {
      const link = UPLOAD_LINK.exec(line);
      this.addPath(link?.[1] ?? link?.[2] ?? LEGACY_UPLOAD.exec(line)?.[1]);
    }
    const typed = text.slice(0, uploads?.index);
    for (const match of typed.matchAll(PROMPT_LINK)) {
      this.addPromptMedia(match[1] ?? match[2]);
    }
    if (typed.includes("<task-notification>")) {
      this.addPath(parseTaskNotification(typed).outputFile);
    }
  }

  /** Prompt links stay text, except that local media becomes a preview. */
  private addPromptMedia(destination: string | undefined): void {
    if (!destination) return;
    let path: string;
    try {
      path = decodeURIComponent(destination);
    } catch {
      return;
    }
    const mediaType = parseLocalResourceLink({
      href: `/api/local-image?path=${encodeURIComponent(path)}`,
    })?.mediaType;
    if (mediaType === "image" || mediaType === "video") this.addPath(path);
  }

  addToolUse(block: AppContentBlock): void {
    for (const action of (block._displayActions ?? []) as ToolDisplayAction[]) {
      this.addPath(action.path);
      if (action.kind === "read") this.addPath(action.absolutePath);
    }
    if (!isFields(block.input)) return;
    this.addRendered(block.input);
    this.addPathLinks(block.input._projectPathLinks);
    if (!FILE_TOOLS.has((block.name ?? "").toLowerCase().replaceAll("_", "")))
      return;
    this.addPath(block.input.file_path);
    this.addPath(block.input.filePath);
    this.addPath(block.input.path);
    if (typeof block.input._rawPatch === "string") {
      for (const line of block.input._rawPatch.split("\n")) {
        this.addPath(rawPatchHeaderPath(line));
      }
    }
    if (Array.isArray(block.input.changes)) {
      for (const change of block.input.changes) {
        if (isFields(change)) this.addPath(change.path);
      }
    }
  }

  addMessage(message: AppMessage, fileToolIds: ReadonlySet<string>): void {
    if (!isFields(message)) return;
    const row: Fields = message;
    const nested = isFields(row.message) ? row.message : undefined;
    const content = nested?.content ?? row.content;
    this.addRendered(row);
    if (nested) this.addRendered(nested);

    if (typeof content === "string") {
      this.addPathLinks(row._projectPathLinks);
      if (row.type === "user") this.addUserText(content);
      return;
    }
    if (!Array.isArray(content)) return;
    let fileResult = false;
    for (const block of content as AppContentBlock[]) {
      if (!isFields(block)) continue;
      this.addRendered(block);
      if (block.type === "tool_use") this.addToolUse(block);
      if (block.type === "input_image") this.addPath(block.file_path);
      if (block.type === "tool_result") {
        this.addPathLinks(block._projectPathLinks);
        fileResult ||= fileToolIds.has(String(block.tool_use_id));
      }
    }
    if (row.type === "user") {
      this.addUserText(
        (content as AppContentBlock[])
          .map((block) => (block?.type === "text" ? (block.text ?? "") : ""))
          .filter(Boolean)
          .join("\n"),
      );
    }
    const result = row.toolUseResult ?? row.tool_use_result;
    if (isFields(result)) {
      this.addRendered(result);
      if (fileResult) {
        this.addPath(result.filePath);
        if (isFields(result.file)) this.addPath(result.file.filePath);
      }
    }
  }
}

function fileToolIds(session: AppSession): Set<string> {
  const ids = new Set<string>();
  for (const message of session.messages) {
    if (!isFields(message)) continue;
    const row: Fields = message;
    const content = isFields(row.message) ? row.message.content : row.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as AppContentBlock[]) {
      if (
        block?.type === "tool_use" &&
        block.id &&
        FILE_TOOLS.has((block.name ?? "").toLowerCase().replaceAll("_", ""))
      )
        ids.add(block.id);
    }
  }
  return ids;
}

/** Paths as the transcript writes them, relative to the session's project. */
export function visibleTranscriptFilePaths(
  session: AppSession,
  projectId: UrlProjectId,
): ReadonlySet<string> {
  const files = new VisibleFiles(projectId);
  const toolIds = fileToolIds(session);
  for (const message of session.messages) files.addMessage(message, toolIds);
  return files.paths;
}
