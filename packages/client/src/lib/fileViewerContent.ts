import {
  fromUrlProjectId,
  isUrlProjectId,
  type FileContentResponse,
} from "@yep-anywhere/shared";
import type { MouseEvent as ReactMouseEvent } from "react";
import { stripTrailingPathSeparators } from "./text";

/**
 * Check if file is an image.
 */
export function isImageFile(mimeType: string): boolean {
  return mimeType.startsWith("image/");
}

export function isHtmlLikeFile(filePath: string, mimeType: string): boolean {
  return (
    /\.(?:html?|xhtml)$/i.test(filePath) ||
    mimeType === "text/html" ||
    mimeType === "application/xhtml+xml"
  );
}

export function getProjectPath(projectId: string): string | null {
  if (!isUrlProjectId(projectId)) {
    return null;
  }
  try {
    return stripTrailingPathSeparators(fromUrlProjectId(projectId));
  } catch {
    return null;
  }
}

export function getContentStartLine(
  fileData: FileContentResponse | null,
): number {
  return fileData?.contentStartLine ?? 1;
}

export function getContentEndLine(
  fileData: FileContentResponse,
): number | undefined {
  if (fileData.contentEndLine !== undefined) {
    return fileData.contentEndLine;
  }
  if (fileData.content === undefined) {
    return undefined;
  }
  return (
    getContentStartLine(fileData) + fileData.content.split("\n").length - 1
  );
}

export function getContentWindowLabel(
  fileData: FileContentResponse,
): string | null {
  if (!fileData.contentTruncated) {
    return null;
  }
  const endLine = getContentEndLine(fileData);
  const total = fileData.contentTotalLines
    ? ` of ${fileData.contentTotalLines}`
    : "";
  return `Showing lines ${getContentStartLine(fileData)}-${endLine}${total}`;
}

export function fileCommentLocation(
  filePath: string,
  lineStart?: number,
  lineEnd?: number,
): string {
  if (lineStart === undefined) return filePath;
  return `${filePath}:${lineStart}${lineEnd && lineEnd > lineStart ? `-${lineEnd}` : ""}`;
}

export function sourceLineCommentAnchor(
  content: string,
  contentStartLine: number,
  filePath: string,
  lineNumber: number,
) {
  const lines = content.split("\n");
  const lineIndex = lineNumber - contentStartLine;
  if (lineIndex < 0 || lineIndex >= lines.length) return null;
  const snippetStart = Math.max(0, lineIndex - 3);
  const snippetEnd = Math.min(lines.length, lineIndex + 4);
  return {
    location: fileCommentLocation(filePath, lineNumber),
    quote: lines.slice(snippetStart, snippetEnd).join("\n"),
    afterLine: lineNumber,
  };
}

export function markdownSelectionAfterBlock(
  preview: HTMLElement,
  range: Range,
): number | undefined {
  const blocks = Array.from(
    preview.querySelectorAll<HTMLElement>(
      "[data-markdown-rendered] > :not([data-review-comment-inline-host])",
    ),
  );
  let lastIntersecting: number | undefined;
  for (let index = 0; index < blocks.length; index += 1) {
    try {
      if (range.intersectsNode(blocks[index]!)) lastIntersecting = index;
    } catch {
      // A detached range is no longer a usable placement anchor.
    }
  }
  return lastIntersecting;
}

/**
 * A raw file URL that differs per file version, so a media element given it
 * after an edit requests the new bytes instead of keeping what it loaded.
 * The raw routes ignore the extra query parameter.
 */
export function versionedRawFileUrl(
  url: string,
  metadata: FileContentResponse["metadata"],
): string {
  if (metadata.modifiedAt === undefined) return url;
  const separator = url.includes("?") ? "&" : "?";
  return `${url}${separator}v=${metadata.modifiedAt}-${metadata.size}`;
}

function getTargetTopWithinContainer(
  container: HTMLElement,
  target: HTMLElement,
): number {
  const containerRect = container.getBoundingClientRect();
  const targetRect = target.getBoundingClientRect();
  return targetRect.top - containerRect.top + container.scrollTop;
}

export function getFileViewerTargetScrollTop(
  container: HTMLElement,
  target: HTMLElement,
): number {
  if (container.scrollHeight <= container.clientHeight) {
    return 0;
  }
  const targetTop = getTargetTopWithinContainer(container, target);
  const leadIn = container.clientHeight * 0.1;
  const maxScrollTop = Math.max(
    0,
    container.scrollHeight - container.clientHeight,
  );
  return Math.max(0, Math.min(maxScrollTop, targetTop - leadIn));
}

/**
 * Follow a preview's in-page `#fragment` link by scrolling the viewer body.
 * Letting the browser navigate would rewrite the app's own URL and scroll
 * whatever ancestor it chose; the viewer owns its scroll offset. Returns
 * whether the click was a fragment link, followed or not.
 */
export function scrollToMarkdownFragment(
  event: ReactMouseEvent<HTMLElement>,
  preview: HTMLElement | null,
  viewerBody: HTMLElement | null,
): boolean {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey ||
    !(event.target instanceof Element)
  ) {
    return false;
  }
  const href = event.target.closest("a[href]")?.getAttribute("href");
  if (!preview || !href?.startsWith("#")) return false;
  event.preventDefault();
  let id = href.slice(1);
  try {
    id = decodeURIComponent(id);
  } catch {
    // A malformed escape names the id as written.
  }
  // Within this preview: another open viewer may hold the same document ids.
  const target = Array.from(preview.querySelectorAll("[id]")).find(
    (element) => element.id === id,
  );
  if (target instanceof HTMLElement && viewerBody) {
    viewerBody.scrollTop = getFileViewerTargetScrollTop(viewerBody, target);
  }
  return true;
}
