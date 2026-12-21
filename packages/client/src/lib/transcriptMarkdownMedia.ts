import { parseLocalResourceLink } from "@yep-anywhere/shared";
import type { TextItem } from "@yep-anywhere/shared/transcript/items";
import { getPathBasename } from "./text";

export interface TranscriptMarkdownMedia {
  id: string;
  path: string;
  label: string;
  mediaType: "image" | "video";
  sourceIndex: number;
  embedded?: boolean;
}

export function transcriptMarkdownMediaId(
  itemId: string,
  sourceIndex: number,
  mediaType: "image" | "video" = "image",
  embedded = false,
): string {
  return `${itemId}:${embedded ? "embedded" : "inline"}-${mediaType}:${sourceIndex}`;
}

function decodeHtml(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|#39);/g, (entity) => {
    return (
      {
        "&amp;": "&",
        "&lt;": "<",
        "&gt;": ">",
        "&quot;": '"',
        "&apos;": "'",
        "&#39;": "'",
      }[entity] ?? entity
    );
  });
}

function readAttribute(tag: string, attribute: string): string | undefined {
  const value = new RegExp(`\\s${attribute}="([^"]*)"`).exec(tag)?.[1];
  return value === undefined ? undefined : decodeHtml(value);
}

const renderedCache = new WeakMap<
  TextItem,
  readonly TranscriptMarkdownMedia[]
>();

/** Server Markdown emits quoted attributes and a closed anchor for each local-media link. */
export function getRenderedTranscriptMedia(
  item: TextItem,
): readonly TranscriptMarkdownMedia[] {
  const cached = renderedCache.get(item);
  if (cached) return cached;

  const refs: TranscriptMarkdownMedia[] = [];
  const html = item.augmentHtml;
  if (html?.includes("local-media")) {
    const indexes = { image: 0, video: 0, embedded: 0 };
    for (const match of html.matchAll(
      /<a\s[^>]*>[\s\S]*?<\/a>|<img\s[^>]*>/gi,
    )) {
      const markup = match[0];
      const tagEnd = markup.indexOf(">");
      const tag = markup.slice(0, tagEnd + 1);
      const embedded = tag.startsWith("<img");
      if (
        embedded
          ? readAttribute(tag, "data-ya-resource") !== "local-media"
          : !readAttribute(tag, "class")
              ?.split(/\s+/)
              .includes("local-media-link")
      )
        continue;
      const mediaType =
        readAttribute(tag, "data-ya-media-type") ??
        readAttribute(tag, "data-media-type");
      if (mediaType !== "image" && mediaType !== "video") continue;
      const sourceIndex = indexes[embedded ? "embedded" : mediaType]++;
      const path =
        readAttribute(tag, "data-ya-path") ||
        parseLocalResourceLink({
          href: readAttribute(tag, embedded ? "src" : "href"),
        })?.path;
      if (!path) continue;
      const label = embedded
        ? readAttribute(tag, "alt")
        : decodeHtml(
            markup
              .slice(tagEnd + 1)
              .replace(
                /<span class="local-media-type">[\s\S]*?<\/span>|<[^>]*>/g,
                "",
              ),
          ).trim();
      refs.push({
        id: transcriptMarkdownMediaId(
          item.id,
          sourceIndex,
          mediaType,
          embedded,
        ),
        sourceIndex,
        embedded,
        label: label || getPathBasename(path),
        mediaType,
        path,
      });
    }
  }
  renderedCache.set(item, refs);
  return refs;
}

export interface PromptMarkdownMedia extends TranscriptMarkdownMedia {
  start: number;
  end: number;
}

/** Prompts stay in their plain-text view around explicit local media links. */
export function getPromptMarkdownMedia(
  text: string,
  itemId: string,
): PromptMarkdownMedia[] {
  const refs: PromptMarkdownMedia[] = [];
  const indexes = { image: 0, video: 0 };
  // Skip fenced and inline code in the same pass as the explicit Markdown links.
  const pattern =
    /^```[^\n]*\n[\s\S]*?(?:^```[^\n]*|$(?![\s\S]))|^~~~[^\n]*\n[\s\S]*?(?:^~~~[^\n]*|$(?![\s\S]))|`+[^`\n]*`+|(?<!\\)!?\[([^\]\n]*)\]\((?:<([^>\n]+)>|([^\s)]+))\)/gm;
  for (const match of text.matchAll(pattern)) {
    const rawPath = match[2] ?? match[3];
    if (
      !rawPath ||
      rawPath.startsWith("//") ||
      !/^(?:[./~]|[a-z]:[\\/]|[\w-]+[\\/.])/i.test(rawPath)
    )
      continue;
    if (/^[a-z][\w+.-]*:/i.test(rawPath) && !/^[a-z]:[\\/]/i.test(rawPath))
      continue;
    let path: string;
    try {
      path = decodeURIComponent(rawPath);
    } catch {
      continue;
    }
    const mediaType = parseLocalResourceLink({
      href: `/api/local-image?path=${encodeURIComponent(path)}`,
    })?.mediaType;
    if (mediaType !== "image" && mediaType !== "video") continue;
    const sourceIndex = indexes[mediaType]++;
    refs.push({
      id: transcriptMarkdownMediaId(itemId, sourceIndex, mediaType),
      path,
      label: match[1] || getPathBasename(path),
      mediaType,
      sourceIndex,
      start: match.index,
      end: match.index + match[0].length,
    });
  }
  return refs;
}
