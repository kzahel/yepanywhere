import { stat } from "node:fs/promises";
import {
  type CodexSessionEntry,
  parseCodexSessionEntry,
} from "@yep-anywhere/shared";
import { iterateJsonlLineRecords } from "../utils/jsonl.js";
import {
  agentMappingDigest,
  type CodexAgentMapping,
  type CodexAgentMappingCache,
  CodexAgentMappingCollector,
  collectCodexAgentMappings,
  verifyMappingCache,
} from "./codex-agent-mappings.js";
import type { CodexReadMetrics } from "./codex-read-metrics.js";
import type { CodexSessionFile } from "./codex-shared-scan-cache.js";

export interface CodexAgentMappingCacheStats {
  sessions: number;
  mappings: number;
}

/**
 * One reader's spawn-call mappings per parent session. Sole owner of the
 * cached records, their verified flag and the listeners told of new anchors.
 */
export class CodexAgentMappingStore {
  private readonly agentMappingCache: Map<string, CodexAgentMappingCache> =
    new Map();
  private readonly mappingListeners = new Set<(parentId: string) => void>();
  private readonly isRetired: () => boolean;
  private readonly readMetrics: CodexReadMetrics;

  constructor(options: {
    isRetired: () => boolean;
    readMetrics: CodexReadMetrics;
  }) {
    this.isRetired = options.isRetired;
    this.readMetrics = options.readMetrics;
  }

  get(parentId: string): CodexAgentMappingCache | undefined {
    return this.agentMappingCache.get(parentId);
  }

  clear(): void {
    this.agentMappingCache.clear();
  }

  clearListeners(): void {
    this.mappingListeners.clear();
  }

  onMappingsChanged(listener: (parentId: string) => void): () => void {
    this.mappingListeners.add(listener);
    return () => this.mappingListeners.delete(listener);
  }

  /** Prove a record against its file; success is remembered on the record. */
  verify(candidate: CodexAgentMappingCache): Promise<boolean> {
    return verifyMappingCache(candidate).then(
      (verified) => {
        if (verified) candidate.verified = true;
        return verified;
      },
      () => false,
    );
  }

  getAgentMappingCacheStats(): CodexAgentMappingCacheStats {
    let mappings = 0;
    for (const cached of this.agentMappingCache.values()) {
      mappings += cached.mappings.length;
    }
    return { sessions: this.agentMappingCache.size, mappings };
  }

  /** Caches the agent mappings a complete read of the session file describes. */
  cacheAgentMappingsFromEntries(options: {
    sessionId: string;
    filePath: string;
    /** Byte the read began at; a windowed read describes only its own tail. */
    startByte: number;
    /** An oldest page starts at zero but still omits the file's newer tail. */
    completeFile?: boolean;
    stats: Awaited<ReturnType<typeof stat>>;
    entries: readonly CodexSessionEntry[];
  }): void {
    const { sessionId, filePath, startByte, stats, entries } = options;
    const mtimeMs = Number(stats.mtimeMs),
      size = Number(stats.size),
      ctimeMs = Number(stats.ctimeMs);
    const fileIdentity = `${Number(stats.dev)}\0${Number(stats.ino)}`;
    const complete = options.completeFile ?? startByte === 0;
    if (this.isRetired()) return;

    const cached = this.agentMappingCache.get(sessionId);
    if (
      cached?.filePath === filePath &&
      cached.mtimeMs === mtimeMs &&
      cached.ctimeMs === ctimeMs &&
      cached.fileIdentity === fileIdentity &&
      cached.complete &&
      cached.size === size
    ) {
      return;
    }

    const observed = collectCodexAgentMappings(entries);
    // Windowed reads know only their own positive anchors. An empty tail must
    // neither erase historical mappings nor claim complete-file coverage.
    if (!complete && !observed.length) return;
    const mappings =
      !complete &&
      cached?.fileIdentity === fileIdentity &&
      cached.filePath === filePath
        ? [
            ...new Map(
              [...cached.mappings, ...observed].map((m) => [m.toolUseId, m]),
            ).values(),
          ]
        : observed;
    const digest = agentMappingDigest(mappings);
    this.agentMappingCache.set(sessionId, {
      filePath,
      fileIdentity,
      ctimeMs,
      verified: false,
      complete,
      digest,
      mtimeMs,
      size,
      mappings,
    });
    if (cached?.fileIdentity !== fileIdentity || cached.digest !== digest)
      for (const listener of this.mappingListeners) listener(sessionId);
  }

  async readAgentMappings(
    session: CodexSessionFile,
  ): Promise<CodexAgentMapping[]> {
    const startedAt = Date.now();
    const memoryBefore = process.memoryUsage();
    const stats = await stat(session.filePath);
    const cached = this.agentMappingCache.get(session.id);
    if (
      cached?.filePath === session.filePath &&
      cached.mtimeMs === stats.mtimeMs &&
      cached.ctimeMs === stats.ctimeMs &&
      cached.fileIdentity === `${Number(stats.dev)}\0${Number(stats.ino)}` &&
      cached.complete &&
      cached.size === stats.size
    ) {
      this.readMetrics.recordEntryRead({
        startedAt,
        memoryBefore,
        sessionId: session.id,
        filePath: session.filePath,
        purpose: "agent-mapping",
        cacheMode: "read-only",
        cacheStatus: "hit",
        stats,
        parsedEntries: cached.mappings.length,
        dedupedEntries: cached.mappings.length,
      });
      return cached.mappings.map((mapping) => ({ ...mapping }));
    }

    const collector = new CodexAgentMappingCollector();
    const readStartedAt = Date.now();
    let lineCount = 0;
    let maxLineLength = 0;
    let parsedEntries = 0;
    let parseMs = 0;
    for await (const { line, terminated } of iterateJsonlLineRecords(
      session.filePath,
    )) {
      if (!terminated) break;
      lineCount += 1;
      maxLineLength = Math.max(maxLineLength, line.length);
      if (!collector.acceptsLine(line)) {
        continue;
      }

      const parseStartedAt = Date.now();
      const entry = parseCodexSessionEntry(line);
      parseMs += Date.now() - parseStartedAt;
      if (!entry) {
        continue;
      }
      parsedEntries += 1;
      collector.add(entry);
    }
    const readLinesMs = Date.now() - readStartedAt;
    const mappings = collector.result();
    const after = await stat(session.filePath);
    if (
      after.dev !== stats.dev ||
      after.ino !== stats.ino ||
      after.size < stats.size
    )
      throw new Error("Codex launch mapping source replaced during read");
    if (this.isRetired()) return [];
    const cacheStoreStartedAt = Date.now();
    // Appending while this request streams is normal. Return the terminated
    // prefix it observed, without certifying whole-file coverage or caching
    // proof against a version that did not surround the read.
    if (
      after.size === stats.size &&
      after.mtimeMs === stats.mtimeMs &&
      after.ctimeMs === stats.ctimeMs
    ) {
      const digest = agentMappingDigest(mappings);
      const fileIdentity = `${Number(stats.dev)}\0${Number(stats.ino)}`;
      this.agentMappingCache.set(session.id, {
        filePath: session.filePath,
        fileIdentity,
        ctimeMs: stats.ctimeMs,
        verified: true,
        complete: true,
        digest,
        mtimeMs: stats.mtimeMs,
        size: stats.size,
        mappings,
      });
      if (cached?.fileIdentity !== fileIdentity || cached.digest !== digest)
        for (const listener of this.mappingListeners) listener(session.id);
    }
    const cacheStoreMs = Date.now() - cacheStoreStartedAt;
    this.readMetrics.recordEntryRead({
      startedAt,
      memoryBefore,
      sessionId: session.id,
      filePath: session.filePath,
      purpose: "agent-mapping",
      cacheMode: "read-only",
      cacheStatus: "miss",
      stats,
      readLinesMs,
      parseMs,
      cacheStoreMs,
      lineCount,
      parsedEntries,
      dedupedEntries: mappings.length,
      maxLineLength,
    });
    return mappings.map((mapping) => ({ ...mapping }));
  }
}
