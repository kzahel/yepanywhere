import type {
  RenderItem,
  ToolCallItem,
} from "@yep-anywhere/shared/transcript/items";
import { getPathBasename } from "./text";
import { parseTranscriptUserPrompt } from "./transcriptUserPrompt";
import {
  getPromptMarkdownMedia,
  getRenderedTranscriptMedia,
} from "./transcriptMarkdownMedia";

export type SessionTranscriptMedia = {
  id: string;
  sourceItemId: string;
  path: string;
  filePath?: string | null;
  mediaType: "image" | "video";
  markdownSourceIndex?: number;
  embedded?: boolean;
} & (
  | { source: "attachment"; previewUrl?: string }
  | { source: "stored"; mediaId: string }
  | { source: "read"; base64?: string; mimeType?: string }
  | { source: "path" }
);

export function transcriptAttachmentId(itemId: string, path: string): string {
  return `${itemId}:attachment:${path}`;
}

export function transcriptStoredMediaId(mediaId: string): string {
  return `stored:${mediaId}`;
}

export function transcriptToolImageId(toolUseId: string): string {
  return `${toolUseId}:tool-image`;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function getTranscriptReadImage(item: ToolCallItem) {
  const result = record(item.toolResult?.structured);
  const file = record(result?.file);
  if (
    item.status !== "complete" ||
    item.toolResult?.isError ||
    item.toolName.toLowerCase() !== "read" ||
    result?.type !== "image" ||
    !file
  )
    return undefined;
  const input = record(item.toolInput);
  const path = [input?.file_path, input?.path, input?.filePath, file.filePath]
    .find(
      (value): value is string =>
        typeof value === "string" && Boolean(value.trim()),
    )
    ?.trim();
  return {
    path,
    base64:
      typeof file.base64 === "string" && file.base64 ? file.base64 : undefined,
    mimeType: typeof file.type === "string" ? file.type : undefined,
  };
}

function collectToolMedia(item: ToolCallItem): SessionTranscriptMedia[] {
  const media = item.toolResult?.media;
  if (media?.length) {
    const filePath =
      getToolResultImageSourcePath(
        item.toolName,
        item.toolInput,
        media.length,
      ) ??
      (media.length === 1 ? getTranscriptReadImage(item)?.path : undefined) ??
      null;
    return media.flatMap((entry, index) => {
      if (entry.state !== "stored") return [];
      const mediaType = entry.mimeType.startsWith("video/") ? "video" : "image";
      return [
        {
          id: transcriptStoredMediaId(entry.id),
          sourceItemId: item.id,
          source: "stored",
          path: entry.filename || `Media ${index + 1}`,
          filePath,
          mediaId: entry.id,
          mediaType,
        },
      ];
    });
  }

  const read = getTranscriptReadImage(item);
  if (read && (read.path || read.base64)) {
    return [
      {
        id: transcriptToolImageId(item.id),
        sourceItemId: item.id,
        source: "read",
        path: read.path ?? "image",
        filePath: read.path ?? null,
        base64: read.base64,
        mimeType: read.mimeType,
        mediaType: "image",
      },
    ];
  }

  const tool = item.toolName.toLowerCase().replaceAll("_", "");
  const path =
    tool === "viewimage" || tool === "imageview"
      ? getToolResultImageSourcePath(item.toolName, item.toolInput, 1)
      : undefined;
  if (path && item.status === "complete" && !item.toolResult?.isError) {
    return [
      {
        id: transcriptToolImageId(item.id),
        sourceItemId: item.id,
        source: "path",
        path,
        mediaType: "image",
      },
    ];
  }
  return [];
}

const itemCache = new WeakMap<RenderItem, readonly SessionTranscriptMedia[]>();

function collectItemMedia(item: RenderItem): readonly SessionTranscriptMedia[] {
  const cached = itemCache.get(item);
  if (cached) return cached;
  let entries: SessionTranscriptMedia[] = [];

  if (item.type === "tool_call") entries = collectToolMedia(item);
  if (item.type === "text") {
    entries = getRenderedTranscriptMedia(item).map(
      ({ id, path, mediaType, sourceIndex, embedded }) => ({
        id,
        path,
        mediaType,
        source: "path",
        sourceItemId: item.id,
        markdownSourceIndex: sourceIndex,
        embedded,
      }),
    );
  }
  if (item.type === "user_prompt") {
    const { text, uploadedFiles } = parseTranscriptUserPrompt(item.content);
    entries = [
      ...getPromptMarkdownMedia(text, item.id).map(
        ({ id, path, mediaType }): SessionTranscriptMedia => ({
          id,
          path,
          mediaType,
          source: "path",
          sourceItemId: item.id,
        }),
      ),
      ...uploadedFiles
        .filter((file) => file.mimeType.startsWith("image/"))
        .map(
          (file): SessionTranscriptMedia => ({
            id: transcriptAttachmentId(item.id, file.path),
            sourceItemId: item.id,
            source: "attachment",
            path: file.originalName || getPathBasename(file.path),
            filePath: file.path,
            previewUrl: file.previewUrl,
            mediaType: "image",
          }),
        ),
    ];
  }

  itemCache.set(item, entries);
  return entries;
}

export function collectSessionTranscriptMedia(
  items: readonly RenderItem[],
): SessionTranscriptMedia[] {
  const seen = new Set<string>();
  return items.flatMap((item) =>
    collectItemMedia(item).filter(({ id }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }),
  );
}

export function getToolResultImageSourcePath(
  toolName: string,
  toolInput: unknown,
  mediaCount: number,
): string | undefined {
  if (mediaCount !== 1 || !toolInput || typeof toolInput !== "object") {
    return undefined;
  }
  const normalizedToolName = toolName.toLowerCase().replaceAll("_", "");
  if (
    normalizedToolName !== "viewimage" &&
    normalizedToolName !== "imageview" &&
    normalizedToolName !== "read"
  ) {
    return undefined;
  }

  const input = toolInput as Record<string, unknown>;
  const paths = [input.path, input.file_path, input.filePath]
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter(Boolean);
  return new Set(paths).size === 1 ? paths[0] : undefined;
}
