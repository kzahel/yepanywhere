import type {
  CodexHistoryPosition,
  CodexSessionEntry,
  CodexSessionMetaEntry,
} from "@yep-anywhere/shared";
import { parseCodexSessionEntry } from "@yep-anywhere/shared";
import {
  getCodexRolloutFileIdentity,
  getCodexRolloutId,
} from "../utils/codexRolloutFiles.js";
import { iterateJsonlLineRecords, readFirstLine } from "../utils/jsonl.js";

const CODEX_META_READ_MAX_BYTES = 1024 * 1024;

interface CodexRolloutLineageSegment {
  rolloutId: string;
  filePath: string;
  startOrdinal: number;
  end?: CodexHistoryPosition;
}

export interface CodexRolloutLineage {
  requestedSessionId: string;
  canonicalMeta: CodexSessionMetaEntry;
  referenceBacked: boolean;
  segments: CodexRolloutLineageSegment[];
}

export interface CodexLineageReadMetrics {
  lineCount: number;
  parsedEntries: number;
  maxLineLength: number;
  parseMs: number;
  bytesRead: number;
}

export interface CodexLineageEntrySnapshot extends CodexLineageReadMetrics {
  entries: CodexSessionEntry[];
}

export type ResolveCodexRolloutPath = (
  rolloutId: string,
) => Promise<string | null>;

class CodexRolloutLineageError extends Error {
  constructor(sessionId: string, detail: string) {
    super(`Invalid Codex rollout lineage for ${sessionId}: ${detail}`);
    this.name = "CodexRolloutLineageError";
  }
}

function isSafeOffset(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function assertHistoryPosition(
  requestedSessionId: string,
  position: CodexHistoryPosition,
): void {
  if (!isSafeOffset(position.end_byte_offset)) {
    throw new CodexRolloutLineageError(
      requestedSessionId,
      "cutoff byte offset is not a safe non-negative integer",
    );
  }
  if (
    !Number.isSafeInteger(position.end_ordinal_exclusive) ||
    position.end_ordinal_exclusive <= 0
  ) {
    throw new CodexRolloutLineageError(
      requestedSessionId,
      "cutoff cannot include source session metadata",
    );
  }
}

export async function readCodexSessionMeta(
  filePath: string,
  readLine: (
    path: string,
    maxBytes: number,
  ) => Promise<string | null> = readFirstLine,
): Promise<CodexSessionMetaEntry> {
  const firstLine = await readLine(filePath, CODEX_META_READ_MAX_BYTES);
  const entry = firstLine ? parseCodexSessionEntry(firstLine) : null;
  if (entry?.type !== "session_meta") {
    throw new Error(`Codex rollout has no readable session_meta: ${filePath}`);
  }
  return entry;
}

/**
 * Resolve the immutable rollout segments that form one logical Codex thread.
 * This mirrors Codex Core's local rollout-lineage rules while leaving path
 * discovery with the caller, which already owns the rollout catalog.
 */
export async function resolveCodexRolloutLineage(options: {
  requestedSessionId: string;
  leafFilePath: string;
  resolveRolloutPath: ResolveCodexRolloutPath;
  maxSegments?: number;
  signal?: AbortSignal;
  readMeta?: (path: string) => Promise<CodexSessionMetaEntry>;
}): Promise<CodexRolloutLineage> {
  const { requestedSessionId, leafFilePath, resolveRolloutPath } = options;
  const readMeta = options.readMeta ?? readCodexSessionMeta;
  const canonicalMeta = await readMeta(leafFilePath);
  if (canonicalMeta.payload.id !== requestedSessionId) {
    throw new CodexRolloutLineageError(
      requestedSessionId,
      "selected rollout belongs to another thread",
    );
  }

  if (!canonicalMeta.payload.history_base) {
    return {
      requestedSessionId,
      canonicalMeta,
      referenceBacked: false,
      segments: [],
    };
  }

  const segments: CodexRolloutLineageSegment[] = [];
  const seen = new Set<string>();
  let filePath = leafFilePath;
  let rolloutId = getCodexRolloutId(filePath) ?? requestedSessionId;
  let end: CodexHistoryPosition | undefined;

  for (;;) {
    options.signal?.throwIfAborted();
    if (options.maxSegments !== undefined && seen.size >= options.maxSegments) {
      throw new CodexRolloutLineageError(
        requestedSessionId,
        "bounded lineage limit reached",
      );
    }
    if (seen.has(rolloutId)) {
      throw new CodexRolloutLineageError(requestedSessionId, "cycle detected");
    }
    seen.add(rolloutId);

    const fileIdentity = getCodexRolloutFileIdentity(filePath);
    const fileRolloutId = fileIdentity?.rolloutId;
    if (fileRolloutId && fileRolloutId !== rolloutId) {
      throw new CodexRolloutLineageError(
        requestedSessionId,
        `rollout ${rolloutId} resolved to a different rollout file`,
      );
    }

    const meta =
      filePath === leafFilePath ? canonicalMeta : await readMeta(filePath);
    const metadataOwnerId = fileIdentity?.threadId ?? rolloutId;
    if (meta.payload.id !== metadataOwnerId) {
      throw new CodexRolloutLineageError(
        requestedSessionId,
        `rollout ${rolloutId} metadata belongs to ${meta.payload.id}`,
      );
    }
    if (meta.payload.history_mode !== "paginated") {
      throw new CodexRolloutLineageError(
        requestedSessionId,
        `rollout ${rolloutId} is not paginated`,
      );
    }
    if (end) {
      assertHistoryPosition(requestedSessionId, end);
      if (end.thread_id !== rolloutId) {
        throw new CodexRolloutLineageError(
          requestedSessionId,
          `cutoff identifies ${end.thread_id}, not resolved rollout ${rolloutId}`,
        );
      }
    }

    const historyBase = meta.payload.history_base;
    const startOrdinal = historyBase
      ? historyBase.end_ordinal_exclusive + 1
      : 1;
    if (!Number.isSafeInteger(startOrdinal) || startOrdinal <= 0) {
      throw new CodexRolloutLineageError(
        requestedSessionId,
        `rollout ${rolloutId} has an unsafe starting ordinal`,
      );
    }
    segments.push({
      rolloutId,
      filePath,
      startOrdinal,
      ...(end ? { end } : {}),
    });

    if (!historyBase) break;
    assertHistoryPosition(requestedSessionId, historyBase);
    rolloutId = historyBase.thread_id;
    const sourcePath = await resolveRolloutPath(rolloutId);
    if (!sourcePath) {
      throw new CodexRolloutLineageError(
        requestedSessionId,
        `missing source rollout ${rolloutId}`,
      );
    }
    filePath = sourcePath;
    end = historyBase;
  }

  segments.reverse();
  return {
    requestedSessionId,
    canonicalMeta,
    referenceBacked: true,
    segments,
  };
}

function entryOrdinal(entry: CodexSessionEntry): number | null {
  const ordinal = (entry as { ordinal?: unknown }).ordinal;
  return Number.isSafeInteger(ordinal) && Number(ordinal) >= 0
    ? Number(ordinal)
    : null;
}

/** Rejects a line that a descendant's frozen cutoff does not end cleanly on. */
function assertLineWithinCutoff(
  requestedSessionId: string,
  { rolloutId, end }: CodexRolloutLineageSegment,
  terminated: boolean,
  lineEndByteOffset: number,
): void {
  if (!end) return;
  if (!terminated) {
    throw new CodexRolloutLineageError(
      requestedSessionId,
      `cutoff for rollout ${rolloutId} reaches an incomplete JSONL record`,
    );
  }
  if (lineEndByteOffset > end.end_byte_offset) {
    throw new CodexRolloutLineageError(
      requestedSessionId,
      `cutoff for rollout ${rolloutId} splits a JSONL record`,
    );
  }
}

/** The entry's ordinal, which must directly follow the previous entry's. */
function nextContiguousOrdinal(
  requestedSessionId: string,
  rolloutId: string,
  entry: CodexSessionEntry,
  previousOrdinal: number | null,
): number {
  const ordinal = entryOrdinal(entry);
  if (ordinal === null) {
    throw new CodexRolloutLineageError(
      requestedSessionId,
      `rollout ${rolloutId} has an entry without a safe ordinal`,
    );
  }
  if (previousOrdinal !== null && ordinal !== previousOrdinal + 1) {
    throw new CodexRolloutLineageError(
      requestedSessionId,
      `rollout ${rolloutId} has a non-contiguous ordinal`,
    );
  }
  return ordinal;
}

/** Whether the entry belongs to the segment's own delta. */
function isSegmentDelta(
  { startOrdinal, end }: CodexRolloutLineageSegment,
  entry: CodexSessionEntry,
  ordinal: number,
): boolean {
  return (
    entry.type !== "session_meta" &&
    ordinal >= startOrdinal &&
    (!end || ordinal < end.end_ordinal_exclusive)
  );
}

function assertSegmentComplete(
  requestedSessionId: string,
  { rolloutId, end }: CodexRolloutLineageSegment,
  reachedCutoff: boolean,
  lastOrdinal: number | null,
): void {
  if (!reachedCutoff) {
    throw new CodexRolloutLineageError(
      requestedSessionId,
      `cutoff byte offset is past rollout ${rolloutId}`,
    );
  }
  if (end && lastOrdinal !== end.end_ordinal_exclusive - 1) {
    throw new CodexRolloutLineageError(
      requestedSessionId,
      `cutoff ordinal does not match rollout ${rolloutId}`,
    );
  }
}

/**
 * Iterate one logical reference-backed transcript. The selected child's
 * metadata is emitted once; every physical segment contributes only its local
 * delta and is bounded by the descendant's frozen byte/ordinal position.
 */
export async function* iterateCodexRolloutLineageEntries(
  lineage: CodexRolloutLineage,
  metrics?: CodexLineageReadMetrics,
): AsyncIterable<CodexSessionEntry> {
  if (!lineage.referenceBacked) {
    throw new CodexRolloutLineageError(
      lineage.requestedSessionId,
      "standalone rollout has no lineage to iterate",
    );
  }

  yield lineage.canonicalMeta;

  for (const segment of lineage.segments) {
    let byteOffset = 0;
    let previousOrdinal: number | null = null;
    let reachedCutoff = segment.end === undefined;

    for await (const { line, terminated } of iterateJsonlLineRecords(
      segment.filePath,
    )) {
      if (metrics) {
        metrics.lineCount += 1;
        metrics.maxLineLength = Math.max(metrics.maxLineLength, line.length);
      }
      const lineEndByteOffset =
        byteOffset + Buffer.byteLength(line, "utf8") + (terminated ? 1 : 0);
      if (metrics) {
        metrics.bytesRead += lineEndByteOffset - byteOffset;
      }
      assertLineWithinCutoff(
        lineage.requestedSessionId,
        segment,
        terminated,
        lineEndByteOffset,
      );

      const parseStartedAt = Date.now();
      const entry = line.trim() ? parseCodexSessionEntry(line) : null;
      if (metrics) {
        metrics.parseMs += Date.now() - parseStartedAt;
      }
      if (entry) {
        const ordinal = nextContiguousOrdinal(
          lineage.requestedSessionId,
          segment.rolloutId,
          entry,
          previousOrdinal,
        );
        previousOrdinal = ordinal;

        if (isSegmentDelta(segment, entry, ordinal)) {
          if (metrics) {
            metrics.parsedEntries += 1;
          }
          yield entry;
        }
      } else if (line.trim() && !terminated && !segment.end) {
        // Codex appends active rollout records before their final newline can
        // become visible to a concurrent reader. The detail cache retains the
        // same bytes and completes the record on its next incremental read.
        byteOffset = lineEndByteOffset;
        break;
      } else if (line.trim()) {
        throw new CodexRolloutLineageError(
          lineage.requestedSessionId,
          `rollout ${segment.rolloutId} contains malformed JSONL`,
        );
      }

      byteOffset = lineEndByteOffset;
      if (segment.end && byteOffset === segment.end.end_byte_offset) {
        reachedCutoff = true;
        break;
      }
    }

    assertSegmentComplete(
      lineage.requestedSessionId,
      segment,
      reachedCutoff,
      previousOrdinal,
    );
  }
}

export async function readCodexRolloutLineageEntries(
  lineage: CodexRolloutLineage,
): Promise<CodexLineageEntrySnapshot> {
  const metrics: CodexLineageReadMetrics = {
    lineCount: 0,
    parsedEntries: 0,
    maxLineLength: 0,
    parseMs: 0,
    bytesRead: 0,
  };
  const entries: CodexSessionEntry[] = [];
  for await (const entry of iterateCodexRolloutLineageEntries(
    lineage,
    metrics,
  )) {
    entries.push(entry);
  }
  return { entries, ...metrics };
}
