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

interface PiTailWindowOptions {
  tailCompactions?: number;
  tailTurns?: number;
  afterMessageId?: string;
  needLatestSummary: boolean;
}

/** The scan is over; without a window the full branch reducer must read. */
interface PiScanResult {
  window?: PiTailWindow;
}

/** One backward walk over a transcript: what it has certified so far. */
class PiTailScan {
  private readonly newestFirst: WindowRecord[] = [];
  private readonly seen = new Set<string>();
  /** The parent the next older record must be. */
  private expected: string | null | undefined;
  private compactions = 0;
  private turns = 0;
  private target?: { index: number; cut: "compactions" | "turns" };
  private candidateCompaction: number | undefined;
  private foundAfter = false;
  private intervalTurn: number | undefined;
  private safeCompaction: number | undefined;
  private safeTurn: number | undefined;
  /** The chosen page, kept while older metadata records are checked. */
  private page: PiTailWindow | undefined;
  private model: string | undefined;
  private usage: PiUsageEvidence | null | undefined;

  constructor(private readonly options: PiTailWindowOptions) {}

  /** Takes the next older record; a result ends the scan. */
  accept(entry: PiSessionEntry, offset: number): PiScanResult | undefined {
    if (entry.type === "session") return this.expected ? {} : undefined;
    if (!this.follow(entry)) return {};
    this.readSummary(entry);
    if (this.page)
      return this.summarySettled() ? this.finish(this.page) : undefined;
    const index = this.newestFirst.length;
    this.newestFirst.push({ entry, offset });

    const boundary = isPiUserEntry(entry) || isPiCompaction(entry);
    const visibleId = piWindowMessageId(entry);
    if (visibleId && this.candidateCompaction !== undefined)
      this.safeCompaction = this.candidateCompaction;
    if (boundary) this.safeTurn = this.intervalTurn ?? this.safeTurn;
    if (
      this.target &&
      (this.target.cut === "compactions" ? visibleId : boundary)
    ) {
      this.page = selectedWindow(
        this.newestFirst,
        this.target.index,
        this.target.cut,
      );
      return !this.page || this.summarySettled()
        ? this.finish(this.page)
        : undefined;
    }
    this.chooseTarget(entry, index, visibleId);
    return undefined;
  }

  /** The result once the walk stopped, at the first record or at a bound. */
  end(atStart: boolean): PiScanResult {
    if (atStart && this.expected) return {};
    if (this.page) return this.finish(this.page, atStart);
    if (atStart)
      return this.finish(
        selectedWindow(this.newestFirst, undefined, undefined),
        true,
      );
    const start = this.safeCompaction ?? this.safeTurn;
    if (start === undefined) return {};
    return this.finish(selectedWindow(this.newestFirst, start, "bytes"));
  }

  /** Whether the record is the current branch's next physical predecessor. */
  private follow(entry: Exclude<PiSessionEntry, { type: "session" }>): boolean {
    if (
      !entry.id ||
      this.seen.has(entry.id) ||
      (!this.page && isPiRetry(entry)) ||
      (this.seen.size > 0 && entry.id !== this.expected)
    )
      return false;
    this.seen.add(entry.id);
    this.expected = entry.parentId;
    return true;
  }

  private readSummary(entry: PiSessionEntry): void {
    if (!this.options.needLatestSummary) return;
    this.model ??= piModelFromEntry(entry);
    if (this.usage === undefined) this.usage = piUsageFromEntry(entry);
  }

  private summarySettled(): boolean {
    return (
      !this.options.needLatestSummary ||
      (this.model !== undefined && this.usage !== undefined)
    );
  }

  private chooseTarget(
    entry: PiSessionEntry,
    index: number,
    visibleId: string | undefined,
  ): void {
    const { afterMessageId, tailTurns, tailCompactions } = this.options;
    if (afterMessageId && holdsMessage(entry, visibleId, afterMessageId))
      this.foundAfter = true;
    if (isPiUserEntry(entry)) {
      this.intervalTurn = index;
      if (
        this.foundAfter ||
        (isPiUserTurn(entry.message.content) && ++this.turns === tailTurns)
      )
        this.target = { index, cut: "turns" };
    }
    if (isPiCompaction(entry)) {
      this.candidateCompaction = index;
      this.intervalTurn = undefined;
      if (this.foundAfter || ++this.compactions === tailCompactions)
        this.target = { index, cut: "compactions" };
    }
  }

  private finish(
    window: PiTailWindow | undefined,
    reachedRoot = false,
  ): PiScanResult {
    if (!window || (!reachedRoot && !this.summarySettled())) return {};
    return {
      window: this.options.needLatestSummary
        ? {
            ...window,
            latest: { model: this.model ?? null, usage: this.usage ?? null },
          }
        : window,
    };
  }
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
  options: PiTailWindowOptions,
): Promise<PiTailWindow | undefined> {
  const state = new PiTailScan(options);
  let decoded = 0;
  let atStart = false;
  scan: for await (const batch of readLinesBackward(filePath, {
    endByte,
    maxBytes: PI_WINDOW_BYTES,
    includeOffsets: true,
  })) {
    for (let i = batch.lines.length - 1; i >= 0; i--) {
      if (decoded++ >= PI_WINDOW_RECORDS) break scan;
      const entry = parsePiLine(batch.lines[i]!);
      if (!entry) continue;
      const result = state.accept(entry, batch.offsets![i]!);
      if (result) return result.window;
    }
    atStart = batch.reachedStart;
  }
  return state.end(atStart).window;
}

type PiUserEntry = Extract<PiSessionEntry, { type: "message" }> & {
  message: { role: "user" };
};

function isPiUserEntry(entry: PiSessionEntry): entry is PiUserEntry {
  return entry.type === "message" && entry.message?.role === "user";
}

function holdsMessage(
  entry: PiSessionEntry,
  visibleId: string | undefined,
  messageId: string,
): boolean {
  return (
    visibleId === messageId ||
    (isPiUserEntry(entry) &&
      Boolean(piInputMessageIds(entry.message)?.includes(messageId)))
  );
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
