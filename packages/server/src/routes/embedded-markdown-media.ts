import { open, realpath } from "node:fs/promises";
import { isAbsolute, relative } from "node:path";
import type { FileContentResponse } from "@yep-anywhere/shared";
import {
  openProjectRelativeFile,
  readFileHandleBounded,
} from "../utils/projectFileAccess.js";
import { getMimeType } from "./file-content-types.js";
import { isPathInsideDirectory } from "./project-file-paths.js";

const MAX_EMBEDDED_MARKDOWN_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_EMBEDDED_MARKDOWN_MEDIA_FILE_BYTES = 2 * 1024 * 1024;

function decodeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&amp;", "&")
    .replaceAll("&quot;", '"')
    .replaceAll("&#039;", "'")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function collectRenderedMarkdownMediaPaths(html: string): string[] {
  const paths = new Set<string>();
  const dataMediaPathPattern = /\bdata-media-path\s*=\s*(["'])(.*?)\1/gi;
  const localImageSrcPattern = /\bsrc\s*=\s*(["'])(.*?)\1/gi;

  for (const match of html.matchAll(dataMediaPathPattern)) {
    const rawPath = match[2];
    if (rawPath) {
      paths.add(decodeHtmlAttribute(rawPath));
    }
  }

  for (const match of html.matchAll(localImageSrcPattern)) {
    const rawSrc = match[2];
    if (!rawSrc) {
      continue;
    }
    try {
      const url = new URL(decodeHtmlAttribute(rawSrc), "http://local");
      if (
        url.origin === "http://local" &&
        url.pathname === "/api/local-image"
      ) {
        const rawPath = url.searchParams.get("path");
        if (rawPath) {
          paths.add(rawPath);
        }
      }
    } catch {
      // Ignore malformed generated HTML references.
    }
  }

  return Array.from(paths);
}

export async function collectEmbeddedMarkdownMedia(
  html: string,
  projectRoot: string,
  strictProjectFileAccess: boolean,
): Promise<FileContentResponse["embeddedMedia"] | undefined> {
  const mediaPaths = collectRenderedMarkdownMediaPaths(html);
  if (mediaPaths.length === 0) {
    return undefined;
  }

  const realRoot = await realpath(projectRoot).catch(() => null);
  if (!realRoot) {
    return undefined;
  }

  let totalBytes = 0;
  const embeddedMedia: NonNullable<FileContentResponse["embeddedMedia"]> = {};
  for (const rawPath of mediaPaths) {
    if (
      !rawPath ||
      !isAbsolute(rawPath) ||
      !isPathInsideDirectory(rawPath, realRoot)
    ) {
      continue;
    }

    const relativePath = relative(realRoot, rawPath);
    const opened = strictProjectFileAccess
      ? await openProjectRelativeFile(realRoot, relativePath)
      : null;
    const realPath = opened
      ? opened.filePath
      : strictProjectFileAccess
        ? null
        : await realpath(rawPath).catch(() => null);
    if (!realPath || !isPathInsideDirectory(realPath, realRoot)) {
      await opened?.handle.close();
      continue;
    }

    const mediaHandle = opened?.handle ?? (await open(realPath, "r"));
    try {
      const stats = opened?.stats ?? (await mediaHandle.stat());
      if (
        !stats.isFile() ||
        stats.size > MAX_EMBEDDED_MARKDOWN_MEDIA_FILE_BYTES ||
        totalBytes + stats.size > MAX_EMBEDDED_MARKDOWN_MEDIA_BYTES
      ) {
        continue;
      }

      const mimeType = getMimeType(realPath);
      if (!mimeType.startsWith("image/")) {
        continue;
      }

      const content = await readFileHandleBounded(
        mediaHandle,
        MAX_EMBEDDED_MARKDOWN_MEDIA_FILE_BYTES,
      );
      if (!content) continue;
      const value = { data: content.toString("base64"), mimeType };
      totalBytes += content.byteLength;
      embeddedMedia[rawPath] = value;
      embeddedMedia[realPath] = value;
      embeddedMedia[relative(realRoot, realPath).replaceAll("\\", "/")] = value;
    } finally {
      await mediaHandle.close();
    }
  }

  return Object.keys(embeddedMedia).length > 0 ? embeddedMedia : undefined;
}
