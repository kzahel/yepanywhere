import type {
  ProviderName,
  ToolResultMedia,
  UrlProjectId,
} from "@yep-anywhere/shared";
import {
  TOOL_RESULT_MEDIA_CANDIDATES,
  type ToolResultMediaCandidate,
  type ToolResultMediaCandidateCarrier,
  sanitizeInlineImageData,
} from "./inlineImageData.js";

export interface ToolResultMediaContext {
  provider: ProviderName;
  /** The project the media is filed under and requested by. */
  projectId: UrlProjectId;
  /** The folder relative file names are read from. */
  projectPath: string;
  /** The reader may not read that folder: only bytes in the messages count. */
  unreadable?: true;
  getSessionId: () => string;
}

export interface ToolResultMediaCaptureOptions {
  preserve: boolean;
  live?: boolean;
}

/** Where a materializer files the media it finds in tool results. */
export interface ToolResultMediaSink {
  shouldPreserveLiveMedia(): boolean;
  capture(
    candidate: ToolResultMediaCandidate,
    context: ToolResultMediaContext,
    toolCallId: string,
    mediaIndex: number,
    options: ToolResultMediaCaptureOptions,
  ): Promise<ToolResultMedia>;
}

interface ToolUseContext {
  name: string;
  input: unknown;
}

type MessageLike = Record<string, unknown> & {
  message?: Record<string, unknown>;
  toolUseResult?: unknown;
  toolResultMedia?: ToolResultMedia[];
};

export class ToolResultMediaMessageMaterializer {
  private readonly toolUses = new Map<string, ToolUseContext>();

  constructor(
    private readonly store: ToolResultMediaSink,
    private readonly context: ToolResultMediaContext,
    private readonly live: boolean,
  ) {}

  async materializeMessages<T extends object>(
    messages: readonly T[],
  ): Promise<T[]> {
    const materialized: T[] = [];
    for (const message of messages) {
      materialized.push(await this.materializeMessage(message));
    }
    return materialized;
  }

  async materializeMessage<T extends object>(input: T): Promise<T> {
    const message = input as MessageLike;
    const blocks = getContentBlocks(message);
    for (const block of blocks) {
      if (
        block.type === "tool_use" &&
        typeof block.id === "string" &&
        typeof block.name === "string"
      ) {
        this.toolUses.set(block.id, { name: block.name, input: block.input });
      }
    }

    const resultBlocks = blocks.filter(isIdentifiedResult);
    if (resultBlocks.length === 0) return input;

    const existingMedia = message.toolResultMedia;
    if (Array.isArray(existingMedia) && existingMedia.length > 0) {
      for (const block of resultBlocks) {
        this.toolUses.delete(String(block.tool_use_id));
      }
      return input;
    }

    const candidatesByToolCallId = new Map<
      string,
      ToolResultMediaCandidate[]
    >();
    for (const block of resultBlocks) {
      candidatesByToolCallId.set(String(block.tool_use_id), []);
    }
    const primaryToolCallId = String(resultBlocks[0]?.tool_use_id ?? "");
    const primaryCandidates =
      candidatesByToolCallId.get(primaryToolCallId) ?? [];
    primaryCandidates.push(...getAttachedCandidates(message));

    const images = extractInlineImages(message, blocks);
    const { toolUseResult } = images;
    primaryCandidates.push(...images.structured);
    candidatesByToolCallId.set(primaryToolCallId, primaryCandidates);
    for (const [toolCallId, candidates] of images.byBlock) {
      const blockCandidates = candidatesByToolCallId.get(toolCallId) ?? [];
      blockCandidates.push(...candidates);
      candidatesByToolCallId.set(toolCallId, blockCandidates);
    }

    const media: ToolResultMedia[] = [];
    for (const [toolCallId, candidates] of candidatesByToolCallId) {
      const toolUse = this.toolUses.get(toolCallId);
      const originalPath = getToolPath(toolUse?.input);
      const normalizedCandidates = deduplicateCandidates(
        candidates.map((candidate) => ({
          ...candidate,
          ...(candidate.originalPath || !originalPath ? {} : { originalPath }),
          ...(candidate.filename || !originalPath
            ? {}
            : { filename: basenameForAnyPlatform(originalPath) }),
        })),
      );

      if (
        normalizedCandidates.length === 0 &&
        toolUse &&
        isPathBackedImageResult(
          toolUse.name,
          toolCallId === primaryToolCallId ? toolUseResult : undefined,
        ) &&
        originalPath
      ) {
        normalizedCandidates.push({
          originalPath,
          filename: basenameForAnyPlatform(originalPath),
        });
      }

      media.push(
        ...(await Promise.all(
          normalizedCandidates.map((candidate, index) =>
            this.store.capture(candidate, this.context, toolCallId, index, {
              live: this.live,
              preserve: this.live && this.store.shouldPreserveLiveMedia(),
            }),
          ),
        )),
      );
      this.toolUses.delete(toolCallId);
    }

    const next = {
      ...message,
      ...changedResults(message, images),
      ...(media.length > 0 ? { toolResultMedia: media } : {}),
    } as MessageLike & ToolResultMediaCandidateCarrier;
    delete next[TOOL_RESULT_MEDIA_CANDIDATES];
    return next as T;
  }
}

interface ExtractedImages {
  toolUseResult: unknown;
  /** Content without image bytes, when any block had them. */
  blocks: Record<string, unknown>[] | undefined;
  structured: ToolResultMediaCandidate[];
  byBlock: [toolCallId: string, candidates: ToolResultMediaCandidate[]][];
}

/** Separate a message's tool results from the image bytes inside them. */
function extractInlineImages(
  message: MessageLike,
  blocks: readonly Record<string, unknown>[],
): ExtractedImages {
  const structured = sanitizeInlineImageData(message.toolUseResult);
  const byBlock: ExtractedImages["byBlock"] = [];
  let contentChanged = false;
  const nextBlocks = blocks.map((block) => {
    if (block.type !== "tool_result" || !Object.hasOwn(block, "content"))
      return block;
    const sanitized = sanitizeInlineImageData(block.content);
    if (typeof block.tool_use_id === "string")
      byBlock.push([block.tool_use_id, sanitized.candidates]);
    if (!sanitized.changed) return block;
    contentChanged = true;
    return { ...block, content: sanitized.value };
  });
  return {
    toolUseResult: structured.value,
    blocks: contentChanged ? nextBlocks : undefined,
    structured: structured.candidates,
    byBlock,
  };
}

function changedResults(
  message: MessageLike,
  { toolUseResult, blocks }: ExtractedImages,
): Partial<MessageLike> {
  return {
    ...(toolUseResult !== message.toolUseResult ? { toolUseResult } : {}),
    ...(blocks
      ? { message: { ...(message.message ?? {}), content: blocks } }
      : {}),
  };
}

/**
 * The tool results as materialization leaves them, without capturing anything:
 * for readers of the text who must see what a materialized message shows.
 */
export function withoutInlineImages<T extends object>(input: T): T {
  const message = input as MessageLike;
  const blocks = getContentBlocks(message);
  if (!blocks.some(isIdentifiedResult) || message.toolResultMedia?.length)
    return input;
  const changes = changedResults(message, extractInlineImages(message, blocks));
  return Object.keys(changes).length > 0 ? { ...input, ...changes } : input;
}

/** A message as someone may see it who cannot read the session's folder. */
export function withoutFileMedia<T extends object>(input: T): T {
  const { toolResultMedia } = input as MessageLike;
  if (
    !Array.isArray(toolResultMedia) ||
    !toolResultMedia.some((media) => media.fileBacked)
  )
    return input;
  return {
    ...input,
    toolResultMedia: toolResultMedia.map(
      (media): ToolResultMedia =>
        media.fileBacked
          ? {
              state: "rejected",
              toolCallId: media.toolCallId,
              reason: "source-unavailable",
              fileBacked: true,
              ...(media.filename ? { filename: media.filename } : {}),
            }
          : media,
    ),
  };
}

function isIdentifiedResult(block: Record<string, unknown>): boolean {
  return block.type === "tool_result" && typeof block.tool_use_id === "string";
}

function getAttachedCandidates(
  message: MessageLike,
): ToolResultMediaCandidate[] {
  return (
    (message as ToolResultMediaCandidateCarrier)[
      TOOL_RESULT_MEDIA_CANDIDATES
    ] ?? []
  );
}

function getContentBlocks(message: MessageLike): Record<string, unknown>[] {
  const content = message.message?.content;
  return Array.isArray(content) ? content.filter(isRecord) : [];
}

function isPathBackedImageResult(
  toolName: string,
  toolUseResult: unknown,
): boolean {
  const normalizedName = toolName.toLowerCase();
  if (
    normalizedName === "viewimage" ||
    normalizedName === "view_image" ||
    normalizedName === "imageview"
  ) {
    return true;
  }
  return isRecord(toolUseResult) && toolUseResult.type === "image";
}

function getToolPath(input: unknown): string | undefined {
  if (!isRecord(input)) return undefined;
  for (const key of ["path", "file_path", "filePath"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function basenameForAnyPlatform(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;
}

function deduplicateCandidates(
  candidates: readonly ToolResultMediaCandidate[],
): ToolResultMediaCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = candidate.dataUrl
      ? `data:${candidate.dataUrl}`
      : candidate.originalPath
        ? `path:${candidate.originalPath}`
        : JSON.stringify(candidate);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
