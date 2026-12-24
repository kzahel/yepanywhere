import type { BigIntStats, Stats } from "node:fs";
import { getLogger } from "../logging/logger.js";
import { isCompressedCodexRolloutPath } from "../utils/codexRolloutFiles.js";
import {
  type CodexWindowFallback,
  warnCodexFullReadFallback,
} from "./full-read-fallback.js";
import type { SessionSummaryReadMode } from "./types.js";

const LOG_ENTRY_READS = process.env.CODEX_READER_LOG_PARSE === "true";

export type CodexEntryReadPurpose =
  | "summary"
  | "detail"
  | "agent-mapping"
  | "subagent";

export interface CodexEntryCacheStats {
  sessions: number;
  entries: number;
  sourceBytes: number;
  partialLineBytes: number;
}

interface CodexEntryReadMetrics {
  event: "codex_entry_read";
  sessionsDir: string;
  projectPath?: string;
  sessionId: string;
  filePath: string;
  purpose: CodexEntryReadPurpose;
  cacheMode: "read-write" | "read-only";
  cacheStatus: "hit" | "append" | "miss";
  fileSize: number;
  fileMtimeMs: number;
  durationMs: number;
  readLinesMs?: number;
  parseMs?: number;
  dedupeMs?: number;
  cacheStoreMs?: number;
  lineCount?: number;
  parsedEntries?: number;
  dedupedEntries?: number;
  maxLineLength?: number;
  heapUsedBefore: number;
  heapUsedAfter: number;
  rssBefore: number;
  rssAfter: number;
  heapUsedDelta: number;
  rssDelta: number;
  entryCache: CodexEntryCacheStats;
}

export interface CodexSummaryStreamMetrics {
  event: "codex_summary_stream";
  readMode: SessionSummaryReadMode;
  sessionsDir: string;
  projectPath?: string;
  sessionId: string;
  filePath: string;
  fileSize: number;
  fileMtimeMs: number;
  compressed: boolean;
  durationMs: number;
  parseMs: number;
  lineCount: number;
  parsedEntries: number;
  dedupedEntries: number;
  skippedDuplicateEntries: number;
  maxLineLength: number;
  stoppedEarly: boolean;
  stopReason: "eof" | "head_complete" | "line_budget" | "byte_budget";
  heapUsedBefore: number;
  heapUsedAfter: number;
  rssBefore: number;
  rssAfter: number;
  heapUsedDelta: number;
  rssDelta: number;
  entryCache: CodexEntryCacheStats;
}

export interface CodexReadMetricsSource {
  sessionsDir: string;
  projectPath?: string;
  slowLogThresholdMs: number;
  entryCacheStats(): CodexEntryCacheStats;
}

/** Warnings reach the default log, which carries no filesystem paths. */
export function withoutCodexPaths(payload: object) {
  const {
    filePath: _file,
    projectPath: _project,
    sessionsDir: _root,
    cacheKey: _key,
    ...rest
  } = payload as Record<string, unknown>;
  return rest;
}

/** Timing and memory records for one reader's rollout reads. */
export class CodexReadMetrics {
  constructor(private readonly source: CodexReadMetricsSource) {}

  recordEntryRead(options: {
    startedAt: number;
    memoryBefore: NodeJS.MemoryUsage;
    sessionId: string;
    filePath: string;
    purpose: CodexEntryReadPurpose;
    cacheMode: CodexEntryReadMetrics["cacheMode"];
    cacheStatus: CodexEntryReadMetrics["cacheStatus"];
    stats: Stats | BigIntStats;
    readLinesMs?: number;
    parseMs?: number;
    dedupeMs?: number;
    cacheStoreMs?: number;
    lineCount?: number;
    parsedEntries?: number;
    dedupedEntries?: number;
    maxLineLength?: number;
    windowFallback?: CodexWindowFallback;
  }): void {
    const durationMs = Date.now() - options.startedAt;
    if (options.windowFallback && options.cacheStatus === "miss")
      warnCodexFullReadFallback({
        sessionId: options.sessionId,
        ...options.windowFallback,
        fileSize: Number(options.stats.size),
        durationMs,
      });
    if (!LOG_ENTRY_READS && durationMs < this.source.slowLogThresholdMs) {
      return;
    }

    const memoryAfter = process.memoryUsage();
    const payload: CodexEntryReadMetrics = {
      event: "codex_entry_read",
      sessionsDir: this.source.sessionsDir,
      ...(this.source.projectPath
        ? { projectPath: this.source.projectPath }
        : {}),
      sessionId: options.sessionId,
      filePath: options.filePath,
      purpose: options.purpose,
      cacheMode: options.cacheMode,
      cacheStatus: options.cacheStatus,
      fileSize: Number(options.stats.size),
      fileMtimeMs: Number(options.stats.mtimeMs),
      durationMs,
      ...(options.readLinesMs !== undefined
        ? { readLinesMs: options.readLinesMs }
        : {}),
      ...(options.parseMs !== undefined ? { parseMs: options.parseMs } : {}),
      ...(options.dedupeMs !== undefined ? { dedupeMs: options.dedupeMs } : {}),
      ...(options.cacheStoreMs !== undefined
        ? { cacheStoreMs: options.cacheStoreMs }
        : {}),
      ...(options.lineCount !== undefined
        ? { lineCount: options.lineCount }
        : {}),
      ...(options.parsedEntries !== undefined
        ? { parsedEntries: options.parsedEntries }
        : {}),
      ...(options.dedupedEntries !== undefined
        ? { dedupedEntries: options.dedupedEntries }
        : {}),
      ...(options.maxLineLength !== undefined
        ? { maxLineLength: options.maxLineLength }
        : {}),
      heapUsedBefore: options.memoryBefore.heapUsed,
      heapUsedAfter: memoryAfter.heapUsed,
      rssBefore: options.memoryBefore.rss,
      rssAfter: memoryAfter.rss,
      heapUsedDelta: memoryAfter.heapUsed - options.memoryBefore.heapUsed,
      rssDelta: memoryAfter.rss - options.memoryBefore.rss,
      entryCache: this.source.entryCacheStats(),
    };

    if (durationMs >= this.source.slowLogThresholdMs) {
      getLogger().warn(
        withoutCodexPaths(payload),
        "CODEX_READER: slow entry read",
      );
      return;
    }
    getLogger().debug(payload, "CODEX_READER: entry read");
  }

  recordSummaryStream(options: {
    startedAt: number;
    memoryBefore: NodeJS.MemoryUsage;
    sessionId: string;
    filePath: string;
    stats: Stats | BigIntStats;
    read: Pick<
      CodexSummaryStreamMetrics,
      | "parseMs"
      | "lineCount"
      | "parsedEntries"
      | "dedupedEntries"
      | "skippedDuplicateEntries"
      | "maxLineLength"
      | "readMode"
      | "stoppedEarly"
      | "stopReason"
    >;
  }): CodexSummaryStreamMetrics {
    const durationMs = Date.now() - options.startedAt;
    const memoryAfter = process.memoryUsage();
    const payload: CodexSummaryStreamMetrics = {
      event: "codex_summary_stream",
      sessionsDir: this.source.sessionsDir,
      ...(this.source.projectPath
        ? { projectPath: this.source.projectPath }
        : {}),
      sessionId: options.sessionId,
      filePath: options.filePath,
      fileSize: Number(options.stats.size),
      fileMtimeMs: Number(options.stats.mtimeMs),
      compressed: isCompressedCodexRolloutPath(options.filePath),
      durationMs,
      parseMs: options.read.parseMs,
      lineCount: options.read.lineCount,
      parsedEntries: options.read.parsedEntries,
      dedupedEntries: options.read.dedupedEntries,
      skippedDuplicateEntries: options.read.skippedDuplicateEntries,
      maxLineLength: options.read.maxLineLength,
      readMode: options.read.readMode,
      stoppedEarly: options.read.stoppedEarly,
      stopReason: options.read.stopReason,
      heapUsedBefore: options.memoryBefore.heapUsed,
      heapUsedAfter: memoryAfter.heapUsed,
      rssBefore: options.memoryBefore.rss,
      rssAfter: memoryAfter.rss,
      heapUsedDelta: memoryAfter.heapUsed - options.memoryBefore.heapUsed,
      rssDelta: memoryAfter.rss - options.memoryBefore.rss,
      entryCache: this.source.entryCacheStats(),
    };

    if (!LOG_ENTRY_READS && durationMs < this.source.slowLogThresholdMs) {
      return payload;
    }

    if (durationMs >= this.source.slowLogThresholdMs) {
      getLogger().warn(
        withoutCodexPaths(payload),
        "CODEX_READER: slow summary stream",
      );
      return payload;
    }
    getLogger().debug(payload, "CODEX_READER: summary stream");
    return payload;
  }
}
