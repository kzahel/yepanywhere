import { stat } from "node:fs/promises";
import {
  type CodexSessionEntry,
  parseCodexSessionEntry,
} from "@yep-anywhere/shared";
import {
  getCodexRolloutActivityTimeMs,
  isCompressedCodexRolloutPath,
} from "../utils/codexRolloutFiles.js";
import { iterateJsonlLines } from "../utils/jsonl.js";
import type { CodexAgentMappingStore } from "./codex-agent-mapping-store.js";
import { validateContiguousCodexOrdinals } from "./codex-agent-mappings.js";
import type { CodexEntryCacheBudget } from "./codex-entry-cache-budget.js";
import {
  appendCodexEntrySource,
  canAppendCodexSource,
  type CodexEntryState,
  codexEntrySourceState,
  isCodexEntrySnapshot,
  nextCodexLeafOrdinal,
  projectCodexLeafEntries,
  recoverCodexAppendMismatch,
  validateCodexSourceOrdinals,
} from "./codex-entry-ingestion.js";
import { tagCodexEntriesNormalizationSource } from "./codex-entry-normalization.js";
import type {
  CodexEntryCacheStats,
  CodexEntryReadPurpose,
  CodexReadMetrics,
} from "./codex-read-metrics.js";
import {
  type CodexRolloutLineage,
  readCodexRolloutLineageEntries,
} from "./codex-rollout-lineage.js";
import type {
  CodexParsedEntrySnapshot,
  CodexRolloutWindowReader,
} from "./codex-rollout-window.js";
import type { CodexWindowFallback } from "./full-read-fallback.js";

type CodexEntryCache = CodexEntryState;

type CodexReadEntrySnapshot = CodexParsedEntrySnapshot;

interface CodexEntrySnapshot {
  entries: CodexSessionEntry[];
  transcriptSnapshotUpdatedAt: string;
}

interface CodexEntryReadOwner {
  promise: Promise<CodexEntryCache | null>;
  joinedCallers: number;
}

interface CodexReadEntriesOptions {
  purpose: CodexEntryReadPurpose;
  cache?: boolean;
  startByte?: number;
  /** Set when a window was asked for and this read replaces it. */
  windowFallback?: CodexWindowFallback;
}

type ResolveCodexLineage = (
  sessionId: string,
  filePath: string,
) => Promise<CodexRolloutLineage>;

export interface CodexEntryReaderOptions {
  isRetired: () => boolean;
  /** Retention budget shared with other readers' parsed transcripts. */
  entryCacheBudget: CodexEntryCacheBudget;
  rolloutWindowReader: CodexRolloutWindowReader;
  agentMappings: CodexAgentMappingStore;
  readMetrics: CodexReadMetrics;
  resolveRolloutLineage: ResolveCodexLineage;
}

/**
 * Reads parsed rollout entries for one session reader. Owns its parsed-entry
 * cache: one read per session at a time, extended in place when the file only
 * grew.
 */
export class CodexEntryReader {
  private entryCache: Map<string, CodexEntryCache> = new Map();
  private entryReadOwners: Map<string, CodexEntryReadOwner> = new Map();
  private entryCacheRevision = 0;
  private readonly isRetired: () => boolean;
  private readonly entryCacheBudget: CodexEntryCacheBudget;
  private readonly rolloutWindowReader: CodexRolloutWindowReader;
  private readonly agentMappings: CodexAgentMappingStore;
  private readonly readMetrics: CodexReadMetrics;
  private readonly resolveRolloutLineage: ResolveCodexLineage;

  constructor(options: CodexEntryReaderOptions) {
    this.isRetired = options.isRetired;
    this.entryCacheBudget = options.entryCacheBudget;
    this.rolloutWindowReader = options.rolloutWindowReader;
    this.agentMappings = options.agentMappings;
    this.readMetrics = options.readMetrics;
    this.resolveRolloutLineage = options.resolveRolloutLineage;
  }

  /** Drop every cached transcript and void the reads still in flight. */
  clear(): void {
    this.entryCacheRevision += 1;
    for (const cached of this.entryCache.values()) {
      this.entryCacheBudget.release(cached);
    }
    this.entryCache.clear();
  }

  /** The retained version of a session's entries, whether or not current. */
  getCached(sessionId: string): Readonly<CodexEntryCache> | undefined {
    return this.entryCache.get(sessionId);
  }

  getEntryCacheStats(): CodexEntryCacheStats {
    let entries = 0;
    let sourceBytes = 0;
    let partialLineBytes = 0;

    for (const cached of this.entryCache.values()) {
      entries += cached.entries.length;
      sourceBytes += cached.sourceBytes;
      partialLineBytes += cached.partialLine.length;
    }

    return {
      sessions: this.entryCache.size,
      entries,
      sourceBytes,
      partialLineBytes,
    };
  }

  async readEntries(
    sessionId: string,
    filePath: string,
    options?: CodexReadEntriesOptions,
  ): Promise<CodexEntrySnapshot> {
    const purpose = options?.purpose ?? "detail";
    const startByte = options?.startByte ?? 0;
    const startedAt = Date.now();
    const memoryBefore = process.memoryUsage();

    for (;;) {
      const shouldWriteCache = !this.isRetired() && (options?.cache ?? true);
      const stats = await stat(filePath);
      const cached = this.entryCache.get(sessionId);

      if (cached && isCodexEntrySnapshot(cached, filePath, startByte, stats)) {
        this.entryCacheBudget.touch(cached);
        this.agentMappings.cacheAgentMappingsFromEntries({
          sessionId,
          filePath,
          startByte,
          stats,
          entries: cached.entries,
        });
        this.readMetrics.recordEntryRead({
          startedAt,
          memoryBefore,
          sessionId,
          filePath,
          purpose,
          cacheMode: shouldWriteCache ? "read-write" : "read-only",
          cacheStatus: "hit",
          stats,
          parsedEntries: cached.entries.length,
          dedupedEntries: cached.entries.length,
        });
        return this.copyEntrySnapshot(cached);
      }

      if (!shouldWriteCache) {
        return this.readEntriesWithoutCache({
          startedAt,
          memoryBefore,
          sessionId,
          filePath,
          purpose,
          stats,
          windowFallback: options?.windowFallback,
        });
      }

      const existingOwner = this.entryReadOwners.get(sessionId);
      if (existingOwner) {
        existingOwner.joinedCallers += 1;
        const joined = await existingOwner.promise;
        if (
          joined?.uncached &&
          // It may have been read before the version this caller asked for.
          isCodexEntrySnapshot(joined, filePath, startByte, stats)
        ) {
          return this.copyEntrySnapshot(joined);
        }
        continue;
      }

      const revision = this.entryCacheRevision;
      let owner: CodexEntryReadOwner;
      const promise = this.refreshEntryCache({
        startedAt,
        memoryBefore,
        sessionId,
        filePath,
        purpose,
        revision,
        startByte,
        windowFallback: options?.windowFallback,
      })
        .catch((error) =>
          recoverCodexAppendMismatch(
            error,
            this.entryCache,
            this.entryCacheBudget,
            sessionId,
            cached,
          ),
        )
        .finally(() => {
          if (this.entryReadOwners.get(sessionId) === owner) {
            this.entryReadOwners.delete(sessionId);
          }
        });
      owner = { promise, joinedCallers: 0 };
      this.entryReadOwners.set(sessionId, owner);

      const refreshed = await promise;
      if (
        refreshed &&
        (refreshed.uncached || this.entryCache.get(sessionId) === refreshed)
      ) {
        return this.copyEntrySnapshot(refreshed);
      }
    }
  }

  /**
   * Account a cached entry against the shared retention budget. An entry that
   * alone exceeds the budget is dropped and served uncached; budget pressure
   * from other entries evicts this one later through the release callback.
   */
  private retainEntry(sessionId: string, cached: CodexEntryCache): void {
    const release = () => {
      if (this.entryCache.get(sessionId) === cached) {
        this.entryCache.delete(sessionId);
      }
      cached.uncached = true;
    };
    if (
      this.isRetired() ||
      !this.entryCacheBudget.admit(cached, cached.sourceBytes, release)
    ) {
      release();
    }
  }

  private copyEntrySnapshot(cached: CodexEntryCache): CodexEntrySnapshot {
    return {
      entries: tagCodexEntriesNormalizationSource(
        cached.entries.slice(),
        cached.normalizationSource,
        cached.entries,
      ),
      transcriptSnapshotUpdatedAt: new Date(
        getCodexRolloutActivityTimeMs(cached.filePath, cached),
      ).toISOString(),
    };
  }

  private async refreshEntryCache(options: {
    startedAt: number;
    memoryBefore: NodeJS.MemoryUsage;
    sessionId: string;
    filePath: string;
    purpose: CodexEntryReadPurpose;
    revision: number;
    startByte: number;
    windowFallback?: CodexWindowFallback;
  }): Promise<CodexEntryCache | null> {
    const {
      startedAt,
      memoryBefore,
      sessionId,
      filePath,
      purpose,
      revision,
      startByte,
    } = options;
    const stats = await stat(filePath);
    const cached = this.entryCache.get(sessionId);

    if (cached && isCodexEntrySnapshot(cached, filePath, startByte, stats)) {
      this.entryCacheBudget.touch(cached);
      return cached;
    }

    if (cached && canAppendCodexSource(filePath, cached, stats, startByte)) {
      const parsed = await this.rolloutWindowReader.readEntryRange(
        filePath,
        cached.size,
        stats.size - cached.size,
        Date.now(),
        cached.partialLine,
        cached.appendFence,
      );
      const nextLeafOrdinal = nextCodexLeafOrdinal(
        cached,
        parsed,
        filePath,
        validateContiguousCodexOrdinals,
      );

      if (
        revision !== this.entryCacheRevision ||
        this.entryCache.get(sessionId) !== cached
      ) {
        return null;
      }

      appendCodexEntrySource(cached, parsed, nextLeafOrdinal);
      cached.size = stats.size;
      cached.mtimeMs = stats.mtimeMs;
      cached.ctimeMs = stats.ctimeMs;
      this.retainEntry(sessionId, cached);
      this.agentMappings.cacheAgentMappingsFromEntries({
        sessionId,
        filePath,
        startByte,
        stats,
        entries: cached.entries,
      });
      this.readMetrics.recordEntryRead({
        startedAt,
        memoryBefore,
        sessionId,
        filePath,
        purpose,
        cacheMode: "read-write",
        cacheStatus: "append",
        stats,
        readLinesMs: parsed.readLinesMs,
        parseMs: parsed.parseMs,
        lineCount: parsed.lineCount,
        parsedEntries: parsed.entries.length,
        dedupedEntries: cached.entries.length,
        maxLineLength: parsed.maxLineLength,
      });
      return cached;
    }

    const parsed: CodexReadEntrySnapshot =
      startByte === 0
        ? await this.readEntrySnapshot(sessionId, filePath, stats)
        : await this.rolloutWindowReader.readEntryRange(
            filePath,
            startByte,
            stats.size - startByte,
          );
    // A stale entry the budget evicted during the parse was being replaced
    // anyway; only invalidation or a concurrent replacement voids this parse.
    if (
      revision !== this.entryCacheRevision ||
      this.entryCache.get(sessionId) !== (cached?.uncached ? undefined : cached)
    ) {
      return null;
    }

    const cacheStoreStartedAt = Date.now();
    const refreshed: CodexEntryCache = {
      filePath,
      startByte,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      size: stats.size,
      ...codexEntrySourceState(parsed),
      normalizationSource: {},
    };
    if (cached) {
      this.entryCacheBudget.release(cached);
    }
    this.entryCache.set(sessionId, refreshed);
    this.retainEntry(sessionId, refreshed);
    const cacheStoreMs = Date.now() - cacheStoreStartedAt;
    this.agentMappings.cacheAgentMappingsFromEntries({
      sessionId,
      filePath,
      startByte,
      stats,
      entries: parsed.entries,
    });
    this.readMetrics.recordEntryRead({
      startedAt,
      memoryBefore,
      sessionId,
      filePath,
      purpose,
      cacheMode: "read-write",
      cacheStatus: "miss",
      windowFallback: options.windowFallback,
      stats,
      readLinesMs: parsed.readLinesMs,
      parseMs: parsed.parseMs,
      cacheStoreMs,
      lineCount: parsed.lineCount,
      parsedEntries: parsed.entries.length,
      dedupedEntries: parsed.entries.length,
      maxLineLength: parsed.maxLineLength,
    });
    return refreshed;
  }

  private async readEntriesWithoutCache(options: {
    startedAt: number;
    memoryBefore: NodeJS.MemoryUsage;
    sessionId: string;
    filePath: string;
    purpose: CodexEntryReadPurpose;
    stats: Awaited<ReturnType<typeof stat>>;
    windowFallback?: CodexWindowFallback;
  }): Promise<CodexEntrySnapshot> {
    const { startedAt, memoryBefore, sessionId, filePath, purpose, stats } =
      options;
    const parsed = await this.readEntrySnapshot(sessionId, filePath, stats);
    this.agentMappings.cacheAgentMappingsFromEntries({
      sessionId,
      filePath,
      startByte: 0,
      stats,
      entries: parsed.entries,
    });
    this.readMetrics.recordEntryRead({
      startedAt,
      memoryBefore,
      sessionId,
      filePath,
      purpose,
      cacheMode: "read-only",
      cacheStatus: "miss",
      windowFallback: options.windowFallback,
      stats,
      readLinesMs: parsed.readLinesMs,
      parseMs: parsed.parseMs,
      lineCount: parsed.lineCount,
      parsedEntries: parsed.entries.length,
      dedupedEntries: parsed.entries.length,
      maxLineLength: parsed.maxLineLength,
    });
    return {
      entries: parsed.entries.slice(),
      transcriptSnapshotUpdatedAt: new Date(
        getCodexRolloutActivityTimeMs(filePath, stats),
      ).toISOString(),
    };
  }

  private async readEntrySnapshot(
    sessionId: string,
    filePath: string,
    stats: Awaited<ReturnType<typeof stat>>,
  ): Promise<CodexReadEntrySnapshot> {
    const readStartedAt = Date.now();
    const lineage = await this.resolveRolloutLineage(sessionId, filePath);
    if (lineage.referenceBacked) {
      if (!isCompressedCodexRolloutPath(filePath)) {
        const leafSegment = lineage.segments.at(-1);
        if (
          !leafSegment ||
          leafSegment.filePath !== filePath ||
          leafSegment.end
        ) {
          throw new Error(`Invalid Codex leaf segment for ${sessionId}`);
        }
        const inherited = await readCodexRolloutLineageEntries({
          ...lineage,
          segments: lineage.segments.slice(0, -1),
        });
        const leaf = await this.rolloutWindowReader.readEntryRange(
          filePath,
          0,
          Number(stats.size),
          readStartedAt,
        );
        const leafMeta = leaf.entries[0];
        if (
          leafMeta?.type !== "session_meta" ||
          leafMeta.payload.id !== sessionId
        ) {
          throw new Error(
            `Codex rollout has no matching leaf metadata: ${filePath}`,
          );
        }
        const nextLeafOrdinal = validateCodexSourceOrdinals(
          leaf,
          filePath,
          validateContiguousCodexOrdinals,
        );
        const local = projectCodexLeafEntries(leaf, leafSegment.startOrdinal);
        const parseMs = inherited.parseMs + leaf.parseMs;
        return {
          entries: [...inherited.entries, ...local.entries],
          committedEntries: inherited.entries.length + local.committedEntries,
          leafStartOrdinal: leafSegment.startOrdinal,
          appendFence: leaf.appendFence,
          partialLine: leaf.partialLine,
          nextLeafOrdinal,
          readLinesMs: Math.max(0, Date.now() - readStartedAt - parseMs),
          parseMs,
          lineCount: inherited.lineCount + leaf.lineCount,
          maxLineLength: Math.max(inherited.maxLineLength, leaf.maxLineLength),
          sourceBytes: inherited.bytesRead + leaf.sourceBytes,
        };
      }
      const parsed = await readCodexRolloutLineageEntries(lineage);
      return {
        entries: parsed.entries,
        partialLine: Buffer.alloc(0),
        readLinesMs: Math.max(0, Date.now() - readStartedAt - parsed.parseMs),
        parseMs: parsed.parseMs,
        lineCount: parsed.lineCount,
        maxLineLength: parsed.maxLineLength,
        sourceBytes: parsed.bytesRead,
      };
    }
    if (isCompressedCodexRolloutPath(filePath)) {
      // Line by line: one decompressed string can exceed V8's string limit.
      // Each line is trimmed as the plain reader trims it, so both agree.
      const entries: CodexSessionEntry[] = [];
      let lineCount = 0;
      let maxLineLength = 0;
      let sourceBytes = 0;
      let parseMs = 0;
      for await (const line of iterateJsonlLines(filePath)) {
        lineCount += 1;
        maxLineLength = Math.max(maxLineLength, line.length);
        sourceBytes += Buffer.byteLength(line) + 1;
        const parseStartedAt = Date.now();
        const entry = parseCodexSessionEntry(line.trim());
        parseMs += Date.now() - parseStartedAt;
        if (entry) entries.push(entry);
      }
      const readLinesMs = Math.max(0, Date.now() - readStartedAt - parseMs);
      return {
        entries,
        partialLine: Buffer.alloc(0),
        readLinesMs,
        parseMs,
        lineCount,
        maxLineLength,
        sourceBytes,
      };
    }

    return this.rolloutWindowReader.readEntryRange(
      filePath,
      0,
      Number(stats.size),
      readStartedAt,
    );
  }
}
