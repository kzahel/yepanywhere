import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import {
  captureTranscriptFence,
  TRANSCRIPT_FENCE_MAX_BYTES,
  digestTranscriptFence,
  isTranscriptPrefixOfDigest,
  readTranscriptRange,
  type TranscriptFenceDigest,
  type TranscriptRange,
  type TranscriptRangeRead,
} from "./transcript-ingestion.js";

/**
 * The source adapter for append-only JSONL transcripts (plan 192): bounded
 * batches of decoded records after an opaque cursor, read forward once. It
 * owns framing, the record still being written, segments, skipped-record
 * diagnostics and noticing that the source was replaced, truncated or
 * rewritten. It does not normalize: what a record means is its consumer's.
 */

/** One file of a source. A fork's ancestors end at `end`; the leaf has none. */
export interface AppendSourceSegment {
  path: string;
  end?: number;
}
interface AppendSourceRecord<T> {
  /** Index into the segments the batch was read from. */
  segment: number;
  /** Byte offset of the record's line in its segment. */
  offset: number;
  byteLength: number;
  /** Line number in the segment, from 1; unknown after an older cursor. */
  line?: number;
  entry: T;
}
/** A record that was skipped: malformed, refused by `decode`, or too long. */
interface AppendSourceDiagnostic {
  segment: number;
  offset: number;
  reason: string;
  /** How many records the batch had accepted when this one was skipped. */
  recordIndex: number;
}
export interface AppendSourceBudget {
  /**
   * Source bytes examined per batch, not counting the probes that check the
   * cursor. Never less than twice `recordBytes`, so that a batch starting at
   * a record always reaches its end or the point where it is skipped.
   */
  bytes?: number;
  /** Hard cap on all reads, including cursor probes, when supplied. */
  maxReadBytes?: number;
  /** Newline-terminated lines, counting skipped ones. */
  records?: number;
  /** Longer records are skipped without being buffered or parsed. */
  recordBytes?: number;
  /** Time allowance in milliseconds, checked at read boundaries. */
  deadlineMs?: number;
}
export interface AppendSourceOptions<T> {
  cursor?: string;
  signal: AbortSignal;
  budget?: AppendSourceBudget;
  /**
   * The provider's record for one parsed line. `undefined` leaves the line
   * out without comment; throwing reports it as skipped.
   */
  decode(value: unknown): T | undefined;
  /**
   * A record that cannot be interpreted without its successor. When a batch
   * stops short of the source's end on such a record, the record is left for
   * the next batch.
   */
  holdBack?(entry: T): boolean;
}
export interface AppendSourceBatch<T> {
  records: AppendSourceRecord<T>[];
  /** Where the next batch starts. Opaque; valid only for the same segments. */
  cursor: string;
  /** Earlier batches are void: the cursor no longer described the source. */
  reset: boolean;
  /** Nothing complete is left to read. */
  done: boolean;
  /** The source ends in a record that is still being written. */
  incomplete: boolean;
  /** A record has been skipped since the last reset, in this batch or before. */
  recordErrors: boolean;
  bytesRead: number;
  diagnostics: AppendSourceDiagnostic[];
}

const CURSOR_VERSION = 2;
const BATCH_BYTES = 8 * 1024 * 1024;
const BATCH_RECORDS = 2000;
const BATCH_DEADLINE_MS = 30_000;
const READ_BYTES = 64 * 1024;
const RECORD_BYTES = 1024 * 1024;

interface Cursor {
  v: typeof CURSOR_VERSION;
  /** Digest of the segment list the cursor was issued for. */
  layout: string;
  segment: number;
  offset: number;
  /** Newlines before `offset`; a cursor from before this was kept has none. */
  line?: number;
  /** `offset` is inside a record that is being skipped as too long. */
  dropping: boolean;
  /** A record has been skipped since the last reset. */
  errors: boolean;
  /** Probes over the segment's first `offset` bytes. */
  fence?: TranscriptFenceDigest;
  /** With `fence`: an unchanged size with a changed mtime is a rewrite. */
  fileSize?: number;
  mtime?: number;
}

function layoutOf(segments: readonly AppendSourceSegment[]): string {
  return createHash("sha256")
    .update(
      JSON.stringify(segments.map(({ path, end }) => [path, end ?? null])),
    )
    .digest("base64");
}

/** A cursor from this version and for these segments, or nothing. */
function parseCursor(text: string, layout: string): Cursor | undefined {
  let cursor: Partial<Cursor>;
  try {
    cursor = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (
    cursor?.v !== CURSOR_VERSION ||
    cursor.layout !== layout ||
    !Number.isSafeInteger(cursor.segment) ||
    !Number.isSafeInteger(cursor.offset) ||
    (cursor.segment as number) < 0 ||
    (cursor.offset as number) < 0
  )
    return undefined;
  return cursor as Cursor;
}

/** The budget with its defaults; `deadline` is on the monotonic clock. */
function batchLimits(budget: AppendSourceBudget = {}) {
  const maxRecordBytes = budget.recordBytes ?? RECORD_BYTES;
  return {
    maxRecordBytes,
    maxBytes: Math.max(budget.bytes ?? BATCH_BYTES, 2 * maxRecordBytes),
    maxReadBytes: budget.maxReadBytes ?? Number.POSITIVE_INFINITY,
    maxRecords: budget.records ?? BATCH_RECORDS,
    deadline: performance.now() + (budget.deadlineMs ?? BATCH_DEADLINE_MS),
  };
}

/**
 * Appends leave the prefix just read intact. A shrink or an in-place rewrite
 * voids it, and the batch with it.
 */
function prefixVoided(before: Stats, after: Stats): boolean {
  return (
    after.size < before.size ||
    (after.size === before.size && after.mtimeMs !== before.mtimeMs)
  );
}

/** Reads ranges of one open file, reporting how much of each it could fill. */
function segmentReader(
  file: FileHandle,
  signal: AbortSignal,
  filledRange: (filled: number, requested: number) => void,
): TranscriptRangeRead {
  return async (_path, offset, amount) => {
    signal.throwIfAborted();
    const buffer = Buffer.allocUnsafe(amount);
    let filled = 0;
    while (filled < amount) {
      signal.throwIfAborted();
      const { bytesRead } = await file.read(
        buffer,
        filled,
        amount - filled,
        offset + filled,
      );
      signal.throwIfAborted();
      if (!bytesRead) break;
      filled += bytesRead;
    }
    filledRange(filled, amount);
    return buffer.subarray(0, filled);
  };
}

/** Whether the bytes before the cursor are still the ones it was issued for. */
async function describesSource(
  cursor: Cursor,
  path: string,
  stats: Stats,
  end: number,
  read: TranscriptRangeRead,
): Promise<boolean> {
  if (cursor.offset > end) return false;
  if (
    cursor.fileSize === stats.size &&
    cursor.mtime !== undefined &&
    cursor.mtime !== stats.mtimeMs
  )
    return false;
  return (
    !cursor.fence ||
    (await isTranscriptPrefixOfDigest(read, path, cursor.fence, stats))
  );
}

/** The segment's last accepted record, if it needs its successor. */
function heldBackRecord<T>(
  records: readonly AppendSourceRecord<T>[],
  segment: number,
  holdBack: AppendSourceOptions<T>["holdBack"],
): AppendSourceRecord<T> | undefined {
  const last = records.at(-1);
  return last?.segment === segment && holdBack?.(last.entry) ? last : undefined;
}

export async function readAppendSourceBatch<T>(
  segments: readonly AppendSourceSegment[],
  options: AppendSourceOptions<T>,
): Promise<AppendSourceBatch<T>> {
  const layout = layoutOf(segments);
  const start = (): Cursor => ({
    v: CURSOR_VERSION,
    layout,
    segment: 0,
    offset: 0,
    line: 0,
    dropping: false,
    errors: false,
  });
  const given =
    options.cursor === undefined
      ? undefined
      : parseCursor(options.cursor, layout);
  let cursor = given ?? start();
  // A cursor from another layout or cursor version restarts the source.
  let reset = options.cursor !== undefined && !given;
  const records: AppendSourceRecord<T>[] = [];
  const diagnostics: AppendSourceDiagnostic[] = [];
  const restart = () => {
    reset = true;
    cursor = start();
    records.length = 0;
    diagnostics.length = 0;
  };
  const { maxRecordBytes, maxBytes, maxReadBytes, maxRecords, deadline } =
    batchLimits(options.budget);
  let bytesRead = 0;
  let examined = 0;
  let lines = 0;
  let incomplete = false;
  let done = segments.length === 0;
  const batch = (): AppendSourceBatch<T> => ({
    records,
    cursor: JSON.stringify(cursor),
    reset,
    done,
    incomplete,
    recordErrors: cursor.errors,
    bytesRead,
    diagnostics,
  });
  while (
    cursor.segment < segments.length &&
    examined < maxBytes &&
    lines < maxRecords &&
    performance.now() < deadline
  ) {
    options.signal.throwIfAborted();
    // Leave room to verify the old cursor and capture the next one.
    const probeBytes = TRANSCRIPT_FENCE_MAX_BYTES * (cursor.fence ? 2 : 1);
    if (maxReadBytes - bytesRead <= probeBytes) break;
    const index = cursor.segment;
    const segment = segments[index] as AppendSourceSegment;
    const file = await open(segment.path, "r");
    try {
      const stats = await file.stat();
      const end = Math.min(stats.size, segment.end ?? stats.size);
      let short = false;
      const read = segmentReader(file, options.signal, (filled, requested) => {
        bytesRead += filled;
        if (filled < requested) short = true;
      });
      if (!(await describesSource(cursor, segment.path, stats, end, read))) {
        restart();
        continue;
      }
      const skip = (offset: number, reason: string) => {
        cursor.errors = true;
        diagnostics.push({
          segment: index,
          offset,
          reason,
          recordIndex: records.length,
        });
      };
      const before = cursor.line;
      const numbered = (line: number | undefined) =>
        before === undefined || line === undefined
          ? undefined
          : { line: before + line };
      const accept = (
        text: string,
        offset: number,
        byteLength: number,
        line: number | undefined,
      ) => {
        const entry = options.decode(JSON.parse(text));
        if (entry !== undefined)
          records.push({
            segment: index,
            offset,
            byteLength,
            ...numbered(line),
            entry,
          });
      };
      // The range's last line, when no newline follows it yet.
      const tail: {
        line?: string;
        offset: number;
        byteLength: number;
        number?: number;
      } = {
        offset: 0,
        byteLength: 0,
      };
      /** Whether the unterminated last line already is a whole record. */
      const acceptTail = (): boolean => {
        if (tail.line === undefined) return true;
        try {
          accept(tail.line, tail.offset, tail.byteLength, tail.number);
          return true;
        } catch {
          return false;
        }
      };
      let range: TranscriptRange<null>;
      try {
        range = await readTranscriptRange<null>(
          read,
          segment.path,
          cursor.offset,
          Math.min(
            end - cursor.offset,
            maxBytes - examined,
            maxReadBytes - bytesRead - TRANSCRIPT_FENCE_MAX_BYTES,
          ),
          (line, offset, info) => {
            if (!info.committed) {
              Object.assign(tail, {
                line,
                offset,
                byteLength: info.byteLength,
                number: info.line,
              });
              return null;
            }
            try {
              accept(line, offset, info.byteLength, info.line);
            } catch (error) {
              skip(
                offset,
                error instanceof Error ? error.message : String(error),
              );
            }
            return null;
          },
          undefined,
          undefined,
          {
            chunkBytes: READ_BYTES,
            deadline:
              options.budget?.deadlineMs === undefined ? undefined : deadline,
            maxLines: maxRecords - lines,
            maxLineBytes: maxRecordBytes,
            dropping: cursor.dropping,
            dropped: (offset) =>
              skip(
                offset,
                `Record exceeds the ${maxRecordBytes}-byte search limit`,
              ),
          },
        );
      } catch (error) {
        // The file ended before the size it was opened at: truncated mid-read.
        if (!short) throw error;
        restart();
        return batch();
      }
      const unterminated = range.partialLine.length;
      // The range counts its unterminated line; the budget counts newlines.
      const terminated = range.lineCount - (unterminated ? 1 : 0);
      lines += terminated;
      let newlines = numbered(terminated)?.line;
      examined += range.sourceBytes;
      let offset = cursor.offset + range.sourceBytes;
      let dropping = range.dropping;
      if (unterminated) {
        // A record without its newline is complete only at the end of the
        // source, and only if it already parses. Otherwise it is read again.
        const atEnd = offset >= end;
        const accepted = atEnd && acceptTail();
        if (atEnd && !accepted) incomplete = true;
        if (!accepted) offset -= unterminated;
      }
      const held =
        !incomplete && offset < end
          ? heldBackRecord(records, index, options.holdBack)
          : undefined;
      if (held) {
        records.pop();
        offset = held.offset;
        newlines = held.line === undefined ? undefined : held.line - 1;
        dropping = false;
      }
      if (prefixVoided(stats, await file.stat())) {
        restart();
        return batch();
      }
      const errors = cursor.errors;
      if (offset >= end && index < segments.length - 1)
        cursor = { ...start(), segment: index + 1, errors };
      else {
        cursor = {
          ...start(),
          segment: index,
          offset,
          line: newlines,
          dropping,
          errors,
          fence: digestTranscriptFence(
            await captureTranscriptFence(read, segment.path, {
              dev: stats.dev,
              ino: stats.ino,
              size: offset,
            }),
          ),
          fileSize: stats.size,
          mtime: stats.mtimeMs,
        };
        done = index === segments.length - 1 && (incomplete || offset >= end);
        break;
      }
    } finally {
      await file.close();
    }
  }
  return batch();
}
