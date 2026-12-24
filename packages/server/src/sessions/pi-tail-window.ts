import { stat } from "node:fs/promises";
import type { PiSessionEntry } from "@yep-anywhere/shared/pi-schema";
import { isUserTurn } from "./pagination.js";
import {
  isPiCompaction,
  isPiRetry,
  parsePiLine,
  piAssistantExcerpt,
  piContentText,
  piInputMessageIds,
  piMessageId,
  piModelFromEntry,
  piUsageFromEntry,
  type PiUsageEvidence,
} from "./pi-transcript.js";
import {
  createTailPointQuery,
  readLinesBackward,
  TRANSCRIPT_TAIL_POINT_BYTE_BUDGET,
} from "./transcript-tail.js";

export const PI_SMALL_TRANSCRIPT_BYTES = 256 * 1024;
const PI_WINDOW_BYTES = 8 * 1024 * 1024;
const PI_WINDOW_RECORDS = 8192;

export function piSourceVersion(stats: {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}) {
  return `${stats.dev}:${stats.ino}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`;
}

interface WindowRecord {
  entry: PiSessionEntry;
  offset: number;
}

export interface PiTailWindow {
  path: PiSessionEntry[];
  /** A record on the certified branch and a safe boundary for the next page. */
  start?: { id: string; offset: number };
  cut?: "compactions" | "turns" | "bytes";
  latest?: { model: string | null; usage: PiUsageEvidence | null };
}

/**
 * Every traversed record must be the child's physical predecessor on the
 * current branch. Pi assigns unique IDs within a file and appends children
 * after parents. A tree jump, retry or cross-page tool state uses the full
 * branch reducer. A compaction ends the preceding retry interval. At a user
 * cut, look back through that interval to rule out a deferred retry notice.
 */
export async function readPiTailWindow(
  filePath: string,
  endByte: number,
  options: {
    tailCompactions?: number;
    tailTurns?: number;
    afterMessageId?: string;
    needLatestSummary: boolean;
  },
): Promise<PiTailWindow | undefined> {
  const newestFirst: WindowRecord[] = [];
  const seen = new Set<string>();
  let expected: string | null | undefined;
  let decoded = 0;
  let compactions = 0;
  let turns = 0;
  let target: number | undefined;
  let targetIsCompaction = false;
  let candidateCompaction: number | undefined;
  let foundAfter = false;
  let intervalTurn: number | undefined;
  let safeCompaction: number | undefined;
  let safeTurn: number | undefined;
  let atStart = false;
  let page: PiTailWindow | undefined;
  let model: string | undefined;
  let usage: PiUsageEvidence | null | undefined;
  const summarySettled = () =>
    !options.needLatestSummary || (model !== undefined && usage !== undefined);
  const finish = (window: PiTailWindow | undefined, reachedRoot = false) => {
    if (!window || (!reachedRoot && !summarySettled())) return;
    return options.needLatestSummary
      ? { ...window, latest: { model: model ?? null, usage: usage ?? null } }
      : window;
  };

  scan: for await (const batch of readLinesBackward(filePath, {
    endByte,
    maxBytes: PI_WINDOW_BYTES,
    includeOffsets: true,
  })) {
    for (let i = batch.lines.length - 1; i >= 0; i--) {
      if (decoded++ >= PI_WINDOW_RECORDS) break scan;
      const entry = parsePiLine(batch.lines[i]!);
      if (!entry) continue;
      if (entry.type === "session") {
        if (expected) return;
        continue;
      }
      if (
        !entry.id ||
        seen.has(entry.id) ||
        (!page && isPiRetry(entry)) ||
        (seen.size > 0 && entry.id !== expected)
      )
        return;
      seen.add(entry.id);
      expected = entry.parentId;
      if (options.needLatestSummary) {
        model ??= piModelFromEntry(entry);
        if (usage === undefined) usage = piUsageFromEntry(entry);
      }
      if (page) {
        if (summarySettled()) return finish(page);
        continue;
      }
      const index = newestFirst.length;
      newestFirst.push({ entry, offset: batch.offsets![i]! });

      const user = entry.type === "message" && entry.message?.role === "user";
      const compaction = isPiCompaction(entry);
      const visibleId = piWindowMessageId(entry);
      if (visibleId && candidateCompaction !== undefined)
        safeCompaction = candidateCompaction;
      if (user || compaction) safeTurn = intervalTurn ?? safeTurn;
      if (
        target !== undefined &&
        (targetIsCompaction ? visibleId : user || compaction)
      ) {
        page = selectedWindow(
          newestFirst,
          target,
          targetIsCompaction ? "compactions" : "turns",
        );
        if (!page || summarySettled()) return finish(page);
        // Preserve the page boundary while checking older metadata records.
        continue;
      }

      if (
        options.afterMessageId &&
        (visibleId === options.afterMessageId ||
          (entry.type === "message" &&
            entry.message?.role === "user" &&
            piInputMessageIds(entry.message)?.includes(options.afterMessageId)))
      )
        foundAfter = true;
      if (user) {
        intervalTurn = index;
        if (
          foundAfter ||
          (isPiUserTurn(entry.message.content) && ++turns === options.tailTurns)
        )
          target = index;
      }
      if (compaction) {
        candidateCompaction = index;
        intervalTurn = undefined;
        if (foundAfter || ++compactions === options.tailCompactions) {
          target = index;
          targetIsCompaction = true;
        }
      }
    }
    atStart = batch.reachedStart;
  }

  if (atStart && expected) return;
  if (page) return finish(page, atStart);
  if (atStart)
    return finish(selectedWindow(newestFirst, undefined, undefined), true);
  const start = safeCompaction ?? safeTurn;
  if (start !== undefined)
    return finish(selectedWindow(newestFirst, start, "bytes"));
  return undefined;
}

function piWindowMessageId(entry: PiSessionEntry): string | undefined {
  if (isPiCompaction(entry)) return entry.id;
  if (entry.type !== "message") return;
  const { message } = entry;
  if (
    message?.role === "user" ||
    message?.role === "assistant" ||
    message?.role === "toolResult"
  )
    return piMessageId(entry.id, message);
  return undefined;
}

function isPiUserTurn(content: unknown): boolean {
  // An image keeps the normalized content in block form, even with text.
  const hasImage =
    Array.isArray(content) &&
    content.some(
      (block) =>
        block?.type === "image" &&
        typeof block.data === "string" &&
        block.data &&
        typeof block.mimeType === "string" &&
        block.mimeType.startsWith("image/"),
    );
  return isUserTurn({
    type: "user",
    message: { content: hasImage ? content : piContentText(content) },
  });
}

function selectedWindow(
  entries: WindowRecord[],
  start: number | undefined,
  cut: PiTailWindow["cut"],
): PiTailWindow | undefined {
  const boundary = start === undefined ? undefined : entries[start];
  const path = (start === undefined ? entries : entries.slice(0, start + 1))
    .reverse()
    .map(({ entry }) => entry);
  const pending = new Set<string>();
  for (const entry of path) {
    const message = entry.type === "message" ? entry.message : undefined;
    if (message?.role === "assistant" && Array.isArray(message.content)) {
      for (const call of message.content)
        if (call?.type === "toolCall") pending.add(String(call.id ?? ""));
    }
    if (
      message?.role === "toolResult" &&
      !pending.delete(String(message.toolCallId ?? "")) &&
      boundary
    )
      return;
  }
  return {
    path,
    ...(boundary
      ? {
          start: {
            // The page's first message, which the client sends back as cursor.
            id: piWindowMessageId(boundary.entry) ?? boundary.entry.id,
            offset: boundary.offset,
          },
          cut,
        }
      : {}),
  };
}

export const readPiAgentExcerpt = createTailPointQuery({
  name: "pi-agent-excerpt",
  maxRetainedBytes: 1024 * 1024,
  estimateBytes: (value: string | undefined) => 128 + (value?.length ?? 0) * 2,
  async compute(filePath, size) {
    let expected: string | null | undefined;
    for await (const batch of readLinesBackward(filePath, {
      endByte: size,
      maxBytes: TRANSCRIPT_TAIL_POINT_BYTE_BUDGET,
    })) {
      for (let i = batch.lines.length - 1; i >= 0; i--) {
        const entry = parsePiLine(batch.lines[i]!);
        if (!entry?.id || (expected !== undefined && entry.id !== expected))
          continue;
        if (entry.type === "session") return;
        const message = entry.type === "message" ? entry.message : undefined;
        if (message?.role === "assistant") {
          const excerpt = piAssistantExcerpt(message, false);
          if (excerpt) return excerpt;
        }
        expected = entry.parentId;
        if (!expected) return;
      }
    }
    return undefined;
  },
});

export async function piWindowSourceUnchanged(
  filePath: string,
  version: string,
) {
  const current = await stat(filePath).catch(() => undefined);
  return current?.isFile() && piSourceVersion(current) === version;
}
