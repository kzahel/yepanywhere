import {
  type LocalResourceMediaType,
  parseLineColumn,
} from "@yep-anywhere/shared";
import { isWindowsDriveAbsolutePath } from "./markdown-destination-path.js";
import { escapeHtml } from "./markdown-html-escaping.js";
import { localMediaType } from "./markdown-media-types.js";

const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "qmd"]);

export interface LocalPathReference {
  filePath: string;
  lineNumber?: number;
  columnNumber?: number;
}

interface LocalResourceAttributeOptions {
  mediaType?: LocalResourceMediaType;
  renderMarkdown?: boolean;
}

function stripHrefSuffix(href: string): string {
  return href.split(/[?#]/, 1)[0] ?? "";
}

export function parseLocalPathReference(path: string): LocalPathReference {
  const parsed = parseLineColumn(stripHrefSuffix(path.trim()));
  return {
    filePath: parsed.path,
    lineNumber: parsed.line,
    columnNumber: parsed.column,
  };
}

function toLocalPathReference(
  reference: LocalPathReference | string,
): LocalPathReference {
  return typeof reference === "string"
    ? parseLocalPathReference(reference)
    : reference;
}

export function formatLocalPathReference(
  reference: LocalPathReference,
): string {
  let display = reference.filePath;
  if (reference.lineNumber !== undefined) {
    display += `:${reference.lineNumber}`;
    if (reference.columnNumber !== undefined) {
      display += `:${reference.columnNumber}`;
    }
  }
  return display;
}

/**
 * Check if a string looks like an absolute local file path.
 * Must be a POSIX or Windows absolute path and contain a file extension.
 */
export function isLocalFilePath(href: string): boolean {
  const trimmed = parseLocalPathReference(href).filePath;
  const isPosixAbsolute = trimmed.startsWith("/") && !trimmed.startsWith("//");
  const isWindowsDriveAbsolute = isWindowsDriveAbsolutePath(trimmed);
  if (!isPosixAbsolute && !isWindowsDriveAbsolute) return false;

  // Must have a file extension after the last path separator.
  const basename = trimmed.split(/[\\/]/).pop() ?? "";
  return basename.includes(".");
}

export function getExtension(path: string): string {
  return (
    parseLocalPathReference(path).filePath.split(".").pop() ?? ""
  ).toLowerCase();
}

/**
 * Get the filename from a path.
 */
export function getFileName(path: string): string {
  return parseLocalPathReference(path).filePath.split(/[\\/]/).pop() ?? path;
}

export function isMarkdownExtension(ext: string): boolean {
  return MARKDOWN_EXTENSIONS.has(ext);
}

/**
 * Rewrite a local media path to the local-image API endpoint.
 */
export function localMediaApiUrl(path: string): string {
  return `/api/local-image?path=${encodeURIComponent(
    parseLocalPathReference(path).filePath,
  )}`;
}

/**
 * Rewrite a local text file path to the local-file API endpoint.
 */
function localFileApiUrl(
  reference: LocalPathReference | string,
  options: { renderMarkdown?: boolean } = {},
): string {
  const parsed = toLocalPathReference(reference);
  let url = `/api/local-file?path=${encodeURIComponent(parsed.filePath)}`;
  if (options.renderMarkdown) {
    url += "&render=1";
  }
  if (parsed.lineNumber !== undefined) {
    url += `&line=${parsed.lineNumber}`;
  }
  if (parsed.columnNumber !== undefined) {
    url += `&column=${parsed.columnNumber}`;
  }
  return url;
}

function localResourceDataAttributes(
  kind: "local-file" | "local-media",
  reference: LocalPathReference | string,
  options: LocalResourceAttributeOptions = {},
): string {
  const parsed = toLocalPathReference(reference);
  const attributes: Array<[string, string]> = [
    ["data-ya-resource", kind],
    ["data-ya-path", parsed.filePath],
  ];

  if (parsed.lineNumber !== undefined) {
    attributes.push(["data-ya-line", String(parsed.lineNumber)]);
  }
  if (parsed.columnNumber !== undefined) {
    attributes.push(["data-ya-column", String(parsed.columnNumber)]);
  }
  if (options.renderMarkdown !== undefined) {
    attributes.push([
      "data-ya-render-markdown",
      options.renderMarkdown ? "true" : "false",
    ]);
  }
  if (options.mediaType) {
    attributes.push(["data-ya-media-type", options.mediaType]);
  }

  return attributes
    .map(([name, value]) => `${name}="${escapeHtml(value)}"`)
    .join(" ");
}

export function renderLocalFileLink(
  reference: LocalPathReference | string,
  labelHtml: string,
  options: { renderMarkdown?: boolean; title?: string } = {},
): string {
  return `${renderLocalFileLinkOpen(reference, options)}${labelHtml}</a>`;
}

export function renderLocalFileLinkOpen(
  reference: LocalPathReference | string,
  options: { renderMarkdown?: boolean; title?: string } = {},
): string {
  const parsed = toLocalPathReference(reference);
  const apiUrl = escapeHtml(
    localFileApiUrl(parsed, { renderMarkdown: options.renderMarkdown }),
  );
  const title = options.title ?? formatLocalPathReference(parsed);
  const titleAttr = ` title="${escapeHtml(title)}"`;
  const resourceAttrs = localResourceDataAttributes("local-file", parsed, {
    renderMarkdown: options.renderMarkdown,
  });
  return `<a href="${apiUrl}"${titleAttr} ${resourceAttrs}>`;
}

/**
 * Render a local media file as a clickable placeholder link.
 * The client intercepts clicks on .local-media-link to open a modal.
 */
export function renderLocalMediaLink(
  reference: LocalPathReference | string,
  label: string,
  ext: string,
): string {
  const parts = renderLocalMediaLinkParts(reference, ext);
  const parsed = toLocalPathReference(reference);
  const escapedLabel = escapeHtml(label || getFileName(parsed.filePath));
  return `${parts.open}${escapedLabel}${parts.close}`;
}

export function renderLocalMediaLinkParts(
  reference: LocalPathReference | string,
  ext: string,
): { close: string; open: string } {
  const parsed = toLocalPathReference(reference);
  const apiUrl = escapeHtml(localMediaApiUrl(parsed.filePath));
  const escapedPath = escapeHtml(parsed.filePath);
  const mediaType = localMediaType(ext);
  const typeLabel = mediaType;
  const defaultExpanded = false;
  const toggleVerb = defaultExpanded ? "Collapse" : "Expand";
  const toggleTitle = defaultExpanded
    ? "Collapse inline preview"
    : "Expand inline preview";
  const toggleText = defaultExpanded ? "-" : "+";
  const resourceAttrs = localResourceDataAttributes("local-media", parsed, {
    mediaType,
  });
  return {
    open: `<span class="local-media-link-group"><button type="button" class="local-media-inline-toggle" data-media-path="${escapedPath}" data-media-type="${mediaType}" data-expanded="${defaultExpanded}" aria-label="${toggleVerb} ${mediaType}" aria-expanded="${defaultExpanded}" title="${toggleTitle}">${toggleText}</button><a href="${apiUrl}" class="local-media-link" data-media-type="${mediaType}" ${resourceAttrs}>`,
    close: `<span class="local-media-type">(${typeLabel})</span></a></span><span class="local-media-inline-preview" data-media-path="${escapedPath}" data-media-type="${mediaType}" data-expanded="${defaultExpanded}"></span>`,
  };
}

export function renderDirectLocalImage(
  path: string,
  altText: string,
  title?: string,
) {
  const src = escapeHtml(localMediaApiUrl(path));
  const parsed = parseLocalPathReference(path);
  const mediaType = localMediaType(getExtension(path));
  const altAttr = altText ? ` alt="${escapeHtml(altText)}"` : ' alt=""';
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
  const resourceAttrs = localResourceDataAttributes("local-media", parsed, {
    mediaType,
  });
  return `<img src="${src}"${altAttr}${titleAttr} ${resourceAttrs}>`;
}
