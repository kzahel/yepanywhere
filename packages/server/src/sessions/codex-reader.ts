import { readConversationRows } from "./conversation-rows.js";
import type { ConversationRowQuery } from "./conversation-row-types.js";
import { readCodexIncrementalSnapshot } from "./codex-incremental-snapshot.js";
import type {
  ProviderChildSource,
  ProviderChildObservation,
} from "./ProviderChildRelationshipService.js";
import { readIssueTextBatch } from "./issue-text-reader.js";
import type { IssueReadOptions, IssueReadSegment } from "./issue-text-types.js";
/**
 * CodexSessionReader - Reads Codex sessions from disk.
 *
 * Codex stores sessions at ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
 * with a different format than Claude:
 * - session_meta: Session initialization (id, cwd, timestamp)
 * - response_item: Messages, reasoning, function calls
 * - event_msg: User/agent messages, token counts
 * - turn_context: Per-turn configuration
 *
 * Unlike Claude's DAG structure, Codex sessions are linear.
 */

import { randomUUID } from "node:crypto";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import {
  type CodexSessionEntry,
  type NativeSessionRef,
  type CodexSessionMetaEntry,
  type ProviderChildSessionSummary,
  type UrlProjectId,
  nativeSessionRef,
  parseNativeSessionId,
} from "@yep-anywhere/shared";
import {
  codexChildAgentSession,
  findCodexChildFile,
  ownCodexChildEntries,
} from "./codex-child-transcript.js";
import type { SessionDiscoveryIndex } from "../indexes/SessionDiscoveryIndex.js";
import { locateCodexThread } from "./codex-thread-locator.js";
import { codexRootFileIndex } from "./codex-root-file-index.js";
import type { CodexSpawnIndexLease } from "./codex-spawn-index.js";
import {
  type CodexEntryCacheStats,
  CodexReadMetrics,
  type CodexSummaryStreamMetrics,
} from "./codex-read-metrics.js";
import type { CodexFullReadReason } from "./full-read-fallback.js";
import { resolveNativeSessionRef } from "./SessionIdentityStore.js";
import { getLogger } from "../logging/logger.js";
import {
  canonicalizeProjectPath,
  getProjectIdentityKey,
} from "../projects/paths.js";
import type { SessionSummary } from "../supervisor/types.js";
import {
  getCodexRolloutActivityTimeMs,
  isCompressedCodexRolloutPath,
} from "../utils/codexRolloutFiles.js";
import {
  getCodexRolloutTreeEpoch,
  isCodexRolloutTreeEnumerationTrusted,
} from "./codex-rollout-tree-observation.js";
import {
  type CodexScanOptions,
  type CodexSessionFile,
  codexSessionsInProject,
  codexSharedScanCache,
} from "./codex-shared-scan-cache.js";
import {
  codexMappingAnchors,
  collectCodexAgentMappings,
} from "./codex-agent-mappings.js";
import {
  CodexAgentMappingStore,
  type CodexAgentMappingCacheStats,
} from "./codex-agent-mapping-store.js";
import { createCodexChildSource } from "./codex-child-source.js";
import { CodexEntryReader } from "./codex-entry-reader.js";
import {
  CODEX_SCAN_CACHE_TTL_MS,
  CodexSessionEnumeration,
  findCodexRolloutFiles,
} from "./codex-session-enumeration.js";
import { materializeNativeChildren } from "./codex-child-sessions.js";
import {
  createCodexSessionDiscoveryIndex,
  readCodexSessionFile,
} from "./codex-discovery.js";
import {
  buildSessionSummaryFromEntries,
  buildSessionSummaryFromState,
  cloneSessionSummary,
  type CodexSummaryStreamRead,
  countMessages,
  determineProviderFromEntries,
  extractTitle,
  getCoalescedFullSessionSummary,
  readCodexSummaryStream,
  refreshTailDerivedSummary,
} from "./codex-session-summary.js";
import type { CodexSessionReaderScanMetrics } from "./codex-scan-metrics.js";
import { normalizeSession } from "./normalization.js";
import {
  type CodexRolloutLineage,
  readCodexSessionMeta,
  resolveCodexRolloutLineage,
} from "./codex-rollout-lineage.js";
import {
  type CodexCompactPageSnapshot,
  type CodexCompactTailSnapshot,
  type CodexCompactWindowSnapshot,
  CodexRolloutWindowReader,
} from "./codex-rollout-window.js";
import { readCodexLatestAgentExcerpt } from "./latest-agent-excerpt.js";
import {
  readCodexLatestLaunchSettings,
  recoverCodexLaunchSettings,
} from "./codex-launch-settings.js";
import { SummaryParserClient } from "./summary-parser-worker-client.js";
import {
  type CodexEntryCacheBudget,
  codexEntryCacheBudget,
} from "./codex-entry-cache-budget.js";
import { readCodexAsyncQuestions } from "./codex-async-questions.js";
import type {
  SummaryParserWorkerMode,
  SummaryParserWorkerRequest,
} from "./summary-parser-worker-protocol.js";
import {
  type GetSessionSummaryOptions,
  type GetSessionOptions,
  type ISessionReader,
  type LoadedSession,
  type RecoveredSessionLaunchSettings,
  type SessionListSummary,
  type SessionSummaryReadMode,
  sortProviderChildSessions,
  toSessionListSummary,
} from "./types.js";

export interface CodexSessionReaderOptions {
  /**
   * Base directory for Codex sessions (~/.codex/sessions).
   * Sessions are stored in YYYY/MM/DD/rollout-*.jsonl structure.
   */
  sessionsDir: string;
  /**
   * The project path (cwd) to filter sessions by.
   * Only sessions with this cwd will be listed.
   */
  projectPath?: string;
  dataDir?: string;
  discoveryIndex?: SessionDiscoveryIndex;
  slowLogThresholdMs?: number;
  summaryParserWorkerMode?: SummaryParserWorkerMode;
  summaryParserClient?: SummaryParserClient;
  /** Retention budget for parsed transcripts; process-wide by default. */
  entryCacheBudget?: CodexEntryCacheBudget;
}

const DEFAULT_SLOW_LOG_THRESHOLD_MS = 250;

/**
 * Codex-specific session reader for Codex CLI JSONL files.
 *
 * Handles Codex's linear conversation structure with session_meta,
 * response_item, event_msg, and turn_context entries.
 */
export class CodexSessionReader implements ISessionReader {
  private sessionsDir: string;
  private projectPath?: string;
  private projectIdentityKey?: string;
  private dataDir?: string;
  private discoveryIndex?: SessionDiscoveryIndex;
  private slowLogThresholdMs: number;
  private summaryParserWorkerMode: SummaryParserWorkerMode;
  private summaryParserClient?: SummaryParserClient;
  private lastSummaryStreamMetrics: CodexSummaryStreamMetrics | null = null;

  private retired = false;
  private readonly childIndexLeases = new Set<CodexSpawnIndexLease>();
  private readonly retirementListeners = new Set<() => void>();
  private readonly rolloutWindowReader: CodexRolloutWindowReader;
  private readonly readMetrics: CodexReadMetrics;
  private readonly agentMappings: CodexAgentMappingStore;
  private readonly entryReader: CodexEntryReader;
  private readonly enumeration: CodexSessionEnumeration;

  constructor(options: CodexSessionReaderOptions) {
    this.sessionsDir = options.sessionsDir;
    this.projectPath = options.projectPath
      ? canonicalizeProjectPath(options.projectPath)
      : undefined;
    this.projectIdentityKey = this.projectPath
      ? getProjectIdentityKey(this.projectPath)
      : undefined;
    this.dataDir = options.dataDir;
    this.discoveryIndex =
      options.discoveryIndex ??
      createCodexSessionDiscoveryIndex(options.dataDir, this.sessionsDir);
    this.slowLogThresholdMs = Math.max(
      0,
      options.slowLogThresholdMs ?? DEFAULT_SLOW_LOG_THRESHOLD_MS,
    );
    this.summaryParserWorkerMode = options.summaryParserWorkerMode ?? "off";
    this.summaryParserClient = options.summaryParserClient;
    this.rolloutWindowReader = new CodexRolloutWindowReader(
      (filePath, start, length) => this.readFileRange(filePath, start, length),
    );
    this.readMetrics = new CodexReadMetrics({
      sessionsDir: this.sessionsDir,
      projectPath: this.projectPath,
      slowLogThresholdMs: this.slowLogThresholdMs,
      entryCacheStats: () => this.getEntryCacheStats(),
    });
    this.agentMappings = new CodexAgentMappingStore({
      isRetired: () => this.retired,
      readMetrics: this.readMetrics,
    });
    this.entryReader = new CodexEntryReader({
      isRetired: () => this.retired,
      entryCacheBudget: options.entryCacheBudget ?? codexEntryCacheBudget,
      rolloutWindowReader: this.rolloutWindowReader,
      agentMappings: this.agentMappings,
      readMetrics: this.readMetrics,
      resolveRolloutLineage: (sessionId, filePath) =>
        this.resolveRolloutLineage(sessionId, filePath),
    });
    this.enumeration = new CodexSessionEnumeration({
      sessionsDir: this.sessionsDir,
      projectPath: this.projectPath,
      discoveryIndex: this.discoveryIndex,
      slowLogThresholdMs: this.slowLogThresholdMs,
      findRolloutFiles: (dir, metrics) => this.findJsonlFiles(dir, metrics),
      readSessionMeta: (filePath, scanOptions, metrics) =>
        this.readSessionMeta(filePath, scanOptions, metrics),
    });
  }

  async close(): Promise<void> {
    this.retired = true;
    for (const lease of this.childIndexLeases) lease.close();
    this.childIndexLeases.clear();
    for (const listener of [...this.retirementListeners]) listener();
    this.retirementListeners.clear();
    this.agentMappings.clearListeners();
    this.entryReader.clear();
    // Existing leases may finish reads from retained native metadata after
    // retirement. Background relationship sources release this reader above.
    this.agentMappings.clear();
    const client = this.summaryParserClient;
    this.summaryParserClient = undefined;
    await client?.close();
  }

  invalidateCache(): void {
    this.entryReader.clear();
    this.agentMappings.clear();
    codexSharedScanCache.delete(this.sessionsDir);
  }

  getLastScanMetrics(): CodexSessionReaderScanMetrics | null {
    return this.enumeration.getLastScanMetrics();
  }

  getEntryCacheStats(): CodexEntryCacheStats {
    return this.entryReader.getEntryCacheStats();
  }

  getAgentMappingCacheStats(): CodexAgentMappingCacheStats {
    return this.agentMappings.getAgentMappingCacheStats();
  }

  getLastSummaryStreamMetrics(): CodexSummaryStreamMetrics | null {
    return this.lastSummaryStreamMetrics
      ? { ...this.lastSummaryStreamMetrics }
      : null;
  }

  async listSessions(projectId: UrlProjectId): Promise<SessionSummary[]> {
    const summaries: SessionSummary[] = [];
    const sessions = codexSessionsInProject(
      await this.scanSessions(),
      this.projectIdentityKey,
    );
    for (const session of sessions) {
      const summary = await this.getSessionSummary(session.id, projectId);
      if (summary) {
        summaries.push(summary);
      }
    }

    // Sort by updatedAt descending
    summaries.sort(
      (a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );

    return summaries;
  }

  async getSessionSummary(
    sessionId: string,
    projectId: UrlProjectId,
    options?: GetSessionSummaryOptions,
  ): Promise<SessionSummary | null> {
    const sessionFile = await this.findSessionFile(sessionId);
    if (!sessionFile) return null;

    try {
      const inProcessParser = () =>
        this.buildSessionSummaryFromStream(
          sessionId,
          projectId,
          sessionFile.filePath,
          options,
        );

      if (
        options?.readMode === "head" ||
        this.summaryParserWorkerMode === "off"
      ) {
        if (options?.readMode === "head") {
          return await inProcessParser();
        }

        const stats = await stat(sessionFile.filePath);
        return await getCoalescedFullSessionSummary(
          sessionFile.filePath,
          stats,
          () =>
            this.buildSessionSummaryFromKnownStats(
              sessionId,
              projectId,
              sessionFile.filePath,
              stats,
              options,
            ),
        );
      }

      const stats = await stat(sessionFile.filePath);
      return await getCoalescedFullSessionSummary(
        sessionFile.filePath,
        stats,
        async () => {
          const request: SummaryParserWorkerRequest = {
            type: "parse",
            requestId: randomUUID(),
            provider: "codex",
            filePath: sessionFile.filePath,
            sessionId,
            projectId,
            stats: {
              size: Number(stats.size),
              mtimeMs: Number(stats.mtimeMs),
              mtimeIso: stats.mtime.toISOString(),
            },
            sourceHints: {
              codex: {
                sessionsDir: this.sessionsDir,
                ...(this.projectPath ? { projectPath: this.projectPath } : {}),
                ...(this.dataDir ? { dataDir: this.dataDir } : {}),
              },
            },
          };
          const result = await this.getSummaryParserClient().parse(
            request,
            inProcessParser,
          );
          return result.summary;
        },
      );
    } catch {
      return null;
    }
  }

  async getSessionListSummary(
    sessionId: string,
    projectId: UrlProjectId,
    summaryHint?: SessionListSummary,
    options?: { deferAsyncQuestions?: boolean },
  ): Promise<SessionListSummary | null> {
    if (summaryHint && options?.deferAsyncQuestions) {
      return toSessionListSummary(summaryHint);
    }
    if (summaryHint) {
      const sessionFile = await this.findSessionFile(sessionId);
      if (!sessionFile) return null;
      try {
        return {
          ...toSessionListSummary(summaryHint),
          asyncQuestions: await readCodexAsyncQuestions(sessionFile.filePath),
        };
      } catch {
        // Match summary reads when the provider source becomes unreadable.
        return null;
      }
    }
    const summary = await this.getSessionSummary(sessionId, projectId, {
      readMode: "head",
      deferAsyncQuestions: options?.deferAsyncQuestions,
    });
    return summary ? toSessionListSummary(summary) : null;
  }

  /** Bounded hover-card excerpt; undefined is unknown. */
  async getLastAgentExcerpt(sessionId: string): Promise<string | undefined> {
    const file = await this.findSessionFile(sessionId);
    return file ? readCodexLatestAgentExcerpt(file.filePath) : undefined;
  }

  async getRecoveredLaunchSettings(
    sessionId: string,
  ): Promise<RecoveredSessionLaunchSettings | null> {
    const sessionFile = await this.findSessionFile(sessionId);
    if (!sessionFile) return null;

    try {
      const latest = await readCodexLatestLaunchSettings(
        sessionFile.filePath,
        sessionId,
      );
      if (latest !== undefined) return latest;
      // Unknown from the tail: a missing answer would launch with default
      // permissions, so name the complete read rather than guess.
      getLogger().debug(
        { event: "codex_launch_settings_complete_read", sessionId },
        "Recovering Codex launch settings from the complete rollout",
      );
      const stats = await stat(sessionFile.filePath);
      const read = await this.readSummaryStream(
        sessionId,
        sessionFile.filePath,
        stats,
        "full",
      );
      return recoverCodexLaunchSettings(read.state.latestTurnContext);
    } catch {
      return null;
    }
  }

  async readIssueTextBatch(sessionId: string, options: IssueReadOptions) {
    return readIssueTextBatch(
      "codex",
      await this.appendSegments(sessionId, options.signal),
      options,
    );
  }

  async readConversationRows(sessionId: string, options: ConversationRowQuery) {
    return readConversationRows(
      "codex",
      await this.appendSegments(sessionId, options.signal),
      options,
    );
  }

  /** The rollout, after those it continues, for a bounded forward read. */
  private async appendSegments(
    sessionId: string,
    signal: AbortSignal,
  ): Promise<IssueReadSegment[]> {
    signal.throwIfAborted();
    const file = await this.findSessionFile(sessionId);
    if (!file) throw new Error("Session source unavailable");
    if (file.filePath.endsWith(".gz"))
      throw new Error("Compressed issue indexing is unavailable");
    const lineage = await resolveCodexRolloutLineage({
      requestedSessionId: sessionId,
      leafFilePath: file.filePath,
      resolveRolloutPath: (id) => this.findRolloutPathById(id),
      maxSegments: 32,
      signal,
    });
    return lineage.referenceBacked
      ? lineage.segments.map((segment) => ({
          path: segment.filePath,
          end: segment.end?.end_byte_offset,
          ordinal: true,
        }))
      : [{ path: file.filePath }];
  }

  async getSession(
    sessionId: string,
    projectId: UrlProjectId,
    afterMessageId?: string,
    options?: GetSessionOptions,
  ): Promise<LoadedSession | null> {
    const sessionFile = await this.findSessionFile(sessionId);
    if (!sessionFile) return null;

    try {
      const requestedTailCompactions = options?.tailCompactions;
      const beforeMessageId = options?.beforeMessageId;
      const summaryHint = options?.summaryHint;
      let compactWindow: CodexCompactWindowSnapshot | null = null;
      let referenceBackedHistory = false;
      let fallbackReason: CodexFullReadReason = "missing_summary_hint";
      if (
        Number.isInteger(requestedTailCompactions) &&
        requestedTailCompactions !== undefined &&
        requestedTailCompactions > 0 &&
        (summaryHint?.provider === "codex" ||
          summaryHint?.provider === "codex-oss")
      ) {
        referenceBackedHistory = Boolean(
          (await readCodexSessionMeta(sessionFile.filePath)).payload
            .history_base,
        );
        const stats = await stat(sessionFile.filePath);
        const snapshotUpdatedAt = new Date(
          getCodexRolloutActivityTimeMs(sessionFile.filePath, stats),
        ).toISOString();
        // The hint's relationship to the file was validated where it was
        // fetched, and it only supplies head-derived fields: the window itself
        // is read from the live file. Reject only a hint claiming to be newer
        // than the file, which means the rollout was replaced or rewound
        // rather than appended to.
        if (
          !referenceBackedHistory &&
          summaryHint.updatedAt <= snapshotUpdatedAt
        ) {
          fallbackReason = isCompressedCodexRolloutPath(sessionFile.filePath)
            ? "compressed"
            : afterMessageId
              ? "catch_up_window_unavailable"
              : beforeMessageId
                ? "page_window_unavailable"
                : "tail_window_unavailable";
          compactWindow = afterMessageId
            ? await this.readIncrementalSnapshot(
                sessionId,
                sessionFile.filePath,
                stats,
                requestedTailCompactions,
                afterMessageId,
                summaryHint,
              )
            : beforeMessageId
              ? await this.readCompactPageSnapshot(
                  sessionFile.filePath,
                  stats,
                  requestedTailCompactions,
                  beforeMessageId,
                )
              : await this.readCompactTailSnapshot(
                  sessionFile.filePath,
                  stats,
                  requestedTailCompactions,
                );
          if (compactWindow)
            this.agentMappings.cacheAgentMappingsFromEntries({
              sessionId,
              filePath: sessionFile.filePath,
              startByte: compactWindow.startByte,
              completeFile: false,
              stats,
              entries: compactWindow.entries,
            });
        } else
          fallbackReason = referenceBackedHistory
            ? "reference_backed"
            : "stale_summary_hint";
      }

      const transcriptSnapshot =
        compactWindow ??
        (await this.entryReader.readEntries(sessionId, sessionFile.filePath, {
          purpose: "detail",
          cache: true,
          ...(requestedTailCompactions && requestedTailCompactions > 0
            ? {
                windowFallback: {
                  reason: fallbackReason,
                  tailCompactions: requestedTailCompactions,
                },
              }
            : {}),
        }));
      const { entries, transcriptSnapshotUpdatedAt } = transcriptSnapshot;
      const summary = compactWindow
        ? refreshTailDerivedSummary(
            cloneSessionSummary(summaryHint ?? null),
            compactWindow,
          )
        : await this.buildSessionSummaryFromEntries(
            sessionId,
            projectId,
            entries,
            transcriptSnapshotUpdatedAt,
          );
      if (!summary) return null;

      const provider = compactWindow
        ? summary.provider === "codex-oss"
          ? "codex-oss"
          : "codex"
        : determineProviderFromEntries(entries);
      return {
        summary,
        transcriptSnapshotUpdatedAt,
        ...(compactWindow
          ? {
              readWindow:
                compactWindow.kind === "compact-tail"
                  ? {
                      kind: compactWindow.kind,
                      omittedPrefix: compactWindow.omittedPrefix,
                      startByte: compactWindow.startByte,
                      compactBoundaries: compactWindow.compactBoundaries,
                    }
                  : {
                      kind: compactWindow.kind,
                      omittedPrefix: compactWindow.omittedPrefix,
                      startByte: compactWindow.startByte,
                      endByte: compactWindow.endByte,
                      compactBoundaries: compactWindow.compactBoundaries,
                    },
            }
          : {}),
        data: {
          provider,
          session: {
            entries,
          },
        },
      };
    } catch (error) {
      getLogger().error(
        {
          event: "codex_session_detail_read_failed",
          sessionId,
          filePath: sessionFile.filePath,
          error: error instanceof Error ? error.message : String(error),
        },
        "CODEX_READER: detail read failed",
      );
      throw error;
    }
  }

  async getSessionSummaryIfChanged(
    sessionId: string,
    projectId: UrlProjectId,
    cachedMtime: number,
    cachedSize: number,
  ): Promise<{ summary: SessionSummary; mtime: number; size: number } | null> {
    const sessionFile = await this.findSessionFile(sessionId);
    if (!sessionFile) return null;

    try {
      const stats = await stat(sessionFile.filePath);
      const mtime = stats.mtimeMs;
      const size = stats.size;

      // If mtime and size match cached values, return null (no change)
      if (mtime === cachedMtime && size === cachedSize) {
        return null;
      }

      const summary = await this.getSessionSummary(sessionId, projectId);
      if (!summary) return null;

      return { summary, mtime, size };
    } catch {
      return null;
    }
  }

  async getAgentMappings(
    parentSessionId?: string,
  ): Promise<{ toolUseId: string; agentId: string }[]> {
    if (this.retired) return [];
    const parentSession = parentSessionId
      ? await this.findSessionFile(parentSessionId)
      : null;
    const sessions = parentSessionId
      ? parentSession
        ? [parentSession]
        : []
      : await this.scanSessions();
    const mappings: { toolUseId: string; agentId: string }[] = [];
    const seenToolUseIds = new Set<string>();

    for (const session of sessions) {
      if (
        this.projectIdentityKey &&
        getProjectIdentityKey(session.cwd) !== this.projectIdentityKey
      ) {
        continue;
      }

      for (const mapping of await this.agentMappings.readAgentMappings(
        session,
      )) {
        if (seenToolUseIds.has(mapping.toolUseId)) continue;
        mappings.push(mapping);
        seenToolUseIds.add(mapping.toolUseId);
      }
    }

    return mappings;
  }

  async getAgentSession(
    agentId: string,
    parentSessionId?: string,
  ): ReturnType<ISessionReader["getAgentSession"]> {
    const sessionFile = await findCodexChildFile(agentId, parentSessionId, {
      find: (id) => this.findSessionFile(id),
      rolloutPath: (id) => this.findRolloutPathById(id),
      history: async ({ id, filePath }) =>
        (
          await this.entryReader.readEntries(id, filePath, {
            purpose: "agent-mapping",
            cache: true,
          })
        ).entries,
      launches: collectCodexAgentMappings,
    });
    if (!sessionFile) return null;

    const { entries: rollout, transcriptSnapshotUpdatedAt } =
      await this.entryReader.readEntries(agentId, sessionFile.filePath, {
        purpose: "subagent",
        cache: true,
      });
    const entries = ownCodexChildEntries(rollout, agentId);
    if (entries.length === 0) return null;

    const metaEntry = entries.find((e) => e.type === "session_meta") as
      | CodexSessionMetaEntry
      | undefined;
    if (!metaEntry) return null;

    const { title, fullTitle } = extractTitle(entries);
    const provider = determineProviderFromEntries(entries);
    const summary: SessionSummary = {
      id: agentId,
      projectId: "codex-subagent" as UrlProjectId,
      title,
      fullTitle,
      createdAt: metaEntry.payload.timestamp,
      updatedAt: sessionFile.timestamp,
      messageCount: countMessages(entries),
      ownership: { owner: "none" },
      provider,
    };
    const loaded: LoadedSession = {
      summary,
      transcriptSnapshotUpdatedAt,
      data: {
        provider,
        session: { entries },
      },
    };
    const { messages } = normalizeSession(loaded);
    return codexChildAgentSession(sessionFile, entries, messages);
  }

  getProviderChildSource(
    parent: NativeSessionRef,
  ): ProviderChildSource | undefined {
    if (parent.family !== "codex") return undefined;
    return createCodexChildSource({
      parent,
      owner: this,
      sessionsDir: this.sessionsDir,
      projectIdentityKey: this.projectIdentityKey,
      mappings: this.agentMappings,
      isRetired: () => this.retired,
      onRetire: (listener) => {
        this.retirementListeners.add(listener);
        return () => this.retirementListeners.delete(listener);
      },
      holdIndexLease: (lease) => {
        this.childIndexLeases.add(lease);
        return () => {
          lease.close();
          this.childIndexLeases.delete(lease);
        };
      },
      scanSessions: () => this.scanSessions(),
      catalog: () => this.enumeration.current(),
      discardCatalog: () => this.enumeration.discardCurrent(),
      readFreshSessionMeta: (filePath) =>
        this.readSessionMeta(filePath, undefined, undefined, true),
    });
  }

  /** Explicit fresh native metadata, never a parent-body replay. */
  async listProviderChildSessions(
    parentSessionId: string,
  ): Promise<ProviderChildSessionSummary[]> {
    if (this.retired) return [];
    const native = await this.getNativeSessionRef(
      parseNativeSessionId(parentSessionId),
    );
    if (!native) return [];
    await this.scanSessions();
    const parent = this.enumeration.current()?.sessions.get(parentSessionId);
    if (
      !parent ||
      (this.projectIdentityKey &&
        getProjectIdentityKey(parent.cwd) !== this.projectIdentityKey)
    )
      return [];
    const source = this.getProviderChildSource(native)!;
    let lastObservation: ProviderChildObservation | undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const observation = await source.observe(new AbortController().signal);
        lastObservation = observation;
        if (await source.isCurrent(observation.version))
          return sortProviderChildSessions(
            observation.children.map((c) => c.summary),
          );
      } catch {
        if (this.retired) return [];
        // Raw adapters tolerate disappearing native storage. SQL publication
        // retains its stricter validation; this is only a historical view.
      } finally {
        source.releaseObservation?.();
      }
    }
    return (
      this.listAcceptedProviderChildSessions(parentSessionId) ??
      sortProviderChildSessions(
        lastObservation?.children.map((c) => c.summary) ?? [],
      )
    );
  }

  /** Pure accepted header metadata. Cold callers must explicitly request freshness. */
  listAcceptedProviderChildSessions(
    parentSessionId: string,
  ): ProviderChildSessionSummary[] | undefined {
    if (this.retired) return undefined;
    const entry = this.enumeration.current();
    const parent = entry?.sessions.get(parentSessionId);
    if (
      !entry ||
      !parent ||
      entry.inFlight ||
      entry.applyingChanges ||
      entry.changedPaths.size ||
      entry.needsEnumeration ||
      (this.projectIdentityKey &&
        getProjectIdentityKey(parent.cwd) !== this.projectIdentityKey) ||
      (entry.epoch ?? null) !== getCodexRolloutTreeEpoch(this.sessionsDir) ||
      (!isCodexRolloutTreeEnumerationTrusted(this.sessionsDir, entry.epoch) &&
        (entry.timestamp === undefined ||
          Date.now() - entry.timestamp >= CODEX_SCAN_CACHE_TTL_MS))
    )
      return undefined;
    const cache = this.agentMappings.get(parentSessionId);
    const children = materializeNativeChildren(
      parentSessionId,
      entry,
      cache?.verified &&
        cache.filePath === parent.filePath &&
        cache.size <= parent.size &&
        cache.mtimeMs <= parent.mtime
        ? codexMappingAnchors(cache)
        : undefined,
    );
    return children.length || !entry.incomplete
      ? sortProviderChildSessions(children)
      : undefined;
  }

  /**
   * Scan the sessions directory and find all session files.
   */
  private scanSessions(
    options?: CodexScanOptions,
  ): Promise<readonly CodexSessionFile[]> {
    return this.enumeration.scanSessions(options);
  }

  async observeNativeSessionFile(
    native: NativeSessionRef,
    filePath: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (
      this.retired ||
      signal?.aborted ||
      native.family !== "codex" ||
      native.storageScope !== this.sessionsDir
    )
      return false;
    const fileIndex = codexRootFileIndex(this.sessionsDir);
    const lookupRead = fileIndex.readVersion();
    const actual = await realpath(filePath).catch(() => null);
    if (!actual || this.retired || signal?.aborted || !fileIndex.isCurrent())
      return false;
    const suffix = relative(this.sessionsDir, actual);
    if (
      !suffix ||
      suffix === ".." ||
      suffix.startsWith(`..${sep}`) ||
      isAbsolute(suffix)
    )
      return false;
    const session = await this.readSessionMeta(actual);
    if (
      this.retired ||
      signal?.aborted ||
      !fileIndex.accepts(lookupRead) ||
      !session ||
      session.id !== native.id ||
      session.isSubagent ||
      (this.projectIdentityKey &&
        getProjectIdentityKey(session.cwd) !== this.projectIdentityKey)
    )
      return false;
    this.enumeration.ensureCurrent();
    fileIndex.observePoints([session], lookupRead);
    return fileIndex.getSession(native.id)?.filePath === actual;
  }

  private async findRolloutPathById(rolloutId: string): Promise<string | null> {
    const index = codexRootFileIndex(this.sessionsDir);
    const lookupRead = index.readVersion();
    const path = await index.findRolloutPath(rolloutId, (directory) =>
      this.findJsonlFiles(directory),
    );
    return index.accepts(lookupRead)
      ? path
      : this.findRolloutPathById(rolloutId);
  }

  private resolveRolloutLineage(
    sessionId: string,
    filePath: string,
  ): Promise<CodexRolloutLineage> {
    return resolveCodexRolloutLineage({
      requestedSessionId: sessionId,
      leafFilePath: filePath,
      resolveRolloutPath: (rolloutId) => this.findRolloutPathById(rolloutId),
    });
  }

  async getSessionFilePath(sessionId: string): Promise<string | null> {
    const sessionFile = await this.findSessionFile(sessionId);
    return sessionFile?.filePath ?? null;
  }

  async getNativeSessionRef(
    sessionId: import("@yep-anywhere/shared").NativeSessionId,
  ) {
    const file = await this.findSessionFile(sessionId);
    return file
      ? resolveNativeSessionRef("codex", this.sessionsDir, sessionId)
      : null;
  }

  async getSessionProjectPath(sessionId: string): Promise<string | null> {
    const sessionFile = await this.findSessionFile(sessionId);
    return sessionFile ? canonicalizeProjectPath(sessionFile.cwd) : null;
  }

  async getNativeSessionRefs(
    ids: readonly string[],
  ): Promise<ReadonlyMap<string, NativeSessionRef>> {
    const files = codexSessionsInProject(
      await this.scanSessions(),
      this.projectIdentityKey,
    );
    const scope = await realpath(this.sessionsDir).catch(() => null);
    const requested = new Set(ids),
      refs = new Map<string, NativeSessionRef>();
    if (!scope || this.retired) return refs;
    for (const file of files)
      if (requested.has(file.id)) {
        refs.set(
          file.id,
          nativeSessionRef("codex", scope, parseNativeSessionId(file.id)),
        );
      }
    return refs;
  }

  getIndexScopeKey(sessionDir: string): string {
    return `codex::${sessionDir}::${this.projectIdentityKey ?? "*"}`;
  }

  async listSessionFiles(
    _sessionDir: string,
    options?: CodexScanOptions,
  ): Promise<{ sessionId: string; filePath: string }[]> {
    const sessions = codexSessionsInProject(
      await this.scanSessions(options),
      this.projectIdentityKey,
    );
    return sessions
      .filter(
        (session) =>
          !options?.activeAfterMs || session.mtime >= options.activeAfterMs,
      )
      .map((session) => ({
        sessionId: session.id,
        filePath: session.filePath,
      }));
  }

  /** Root index, fork hint, native `threads` row, then enumeration. */
  private async findSessionFile(
    sessionId: string,
  ): Promise<CodexSessionFile | null> {
    const located = await locateCodexThread({
      sessionsDir: this.sessionsDir,
      threadId: sessionId,
      readMeta: (path) => this.readSessionMeta(path),
      projectIdentityKey: this.projectIdentityKey,
      isRetired: () => this.retired,
    });
    if (located.kind === "retry") return this.findSessionFile(sessionId);
    if (located.kind === "found") return located.session;
    if (located.kind === "retired") return null;
    await this.scanSessions();
    return codexRootFileIndex(this.sessionsDir).getSession(sessionId) ?? null;
  }

  private async readIncrementalSnapshot(
    sessionId: string,
    filePath: string,
    stats: Awaited<ReturnType<typeof stat>>,
    compactBoundaries: number,
    afterMessageId: string,
    summary: SessionSummary,
  ): Promise<CodexCompactTailSnapshot | null> {
    return readCodexIncrementalSnapshot(
      {
        cached: this.entryReader.getCached(sessionId),
        readEntries: (...args) => this.entryReader.readEntries(...args),
        windowReader: this.rolloutWindowReader,
      },
      sessionId,
      filePath,
      stats,
      compactBoundaries,
      afterMessageId,
      summary,
    );
  }

  private async readCompactTailSnapshot(
    filePath: string,
    stats: Awaited<ReturnType<typeof stat>>,
    compactBoundaries: number,
  ): Promise<CodexCompactTailSnapshot | null> {
    return this.rolloutWindowReader.readCompactTailSnapshot(
      filePath,
      stats,
      compactBoundaries,
    );
  }

  private async readCompactPageSnapshot(
    filePath: string,
    stats: Awaited<ReturnType<typeof stat>>,
    compactBoundaries: number,
    beforeMessageId: string,
  ): Promise<CodexCompactPageSnapshot | null> {
    return this.rolloutWindowReader.readCompactPageSnapshot(
      filePath,
      stats,
      compactBoundaries,
      beforeMessageId,
    );
  }

  async getSessionSummaryFromFile(
    sessionId: string,
    projectId: UrlProjectId,
    filePath: string,
    options?: GetSessionSummaryOptions,
  ): Promise<SessionSummary | null> {
    return this.buildSessionSummaryFromStream(
      sessionId,
      projectId,
      filePath,
      options,
    );
  }

  private async buildSessionSummaryFromStream(
    sessionId: string,
    projectId: UrlProjectId,
    filePath: string,
    options?: GetSessionSummaryOptions,
  ): Promise<SessionSummary | null> {
    const stats = await stat(filePath);
    return this.buildSessionSummaryFromKnownStats(
      sessionId,
      projectId,
      filePath,
      stats,
      options,
    );
  }

  private async buildSessionSummaryFromKnownStats(
    sessionId: string,
    projectId: UrlProjectId,
    filePath: string,
    stats: Awaited<ReturnType<typeof stat>>,
    options?: GetSessionSummaryOptions,
  ): Promise<SessionSummary | null> {
    const read = await this.readSummaryStream(
      sessionId,
      filePath,
      stats,
      options?.readMode ?? "full",
    );
    const summary = buildSessionSummaryFromState(
      sessionId,
      projectId,
      filePath,
      stats,
      read.state,
    );
    if (summary && !options?.deferAsyncQuestions)
      summary.asyncQuestions = await readCodexAsyncQuestions(filePath);
    return summary;
  }

  private getSummaryParserClient(): SummaryParserClient {
    this.summaryParserClient ??= new SummaryParserClient({
      mode: this.summaryParserWorkerMode,
    });
    return this.summaryParserClient;
  }

  private async readSummaryStream(
    sessionId: string,
    filePath: string,
    stats: Awaited<ReturnType<typeof stat>>,
    readMode: SessionSummaryReadMode,
  ): Promise<CodexSummaryStreamRead> {
    const startedAt = Date.now();
    const memoryBefore = process.memoryUsage();
    const read = await readCodexSummaryStream(filePath, readMode, () =>
      this.resolveRolloutLineage(sessionId, filePath),
    );
    this.lastSummaryStreamMetrics = this.readMetrics.recordSummaryStream({
      startedAt,
      memoryBefore,
      sessionId,
      filePath,
      stats,
      read,
    });
    return read;
  }

  private buildSessionSummaryFromEntries(
    sessionId: string,
    projectId: UrlProjectId,
    entries: CodexSessionEntry[],
    transcriptSnapshotUpdatedAt: string,
  ): Promise<SessionSummary | null> {
    return buildSessionSummaryFromEntries(
      sessionId,
      projectId,
      entries,
      transcriptSnapshotUpdatedAt,
    );
  }

  private async readFileRange(
    filePath: string,
    start: number,
    length: number,
  ): Promise<Buffer> {
    if (length <= 0) {
      return Buffer.alloc(0);
    }

    const handle = await open(filePath, "r");
    try {
      const buffer = Buffer.alloc(length);
      let totalBytesRead = 0;
      while (totalBytesRead < length) {
        const { bytesRead } = await handle.read(
          buffer,
          totalBytesRead,
          length - totalBytesRead,
          start + totalBytesRead,
        );
        if (bytesRead === 0) break;
        totalBytesRead += bytesRead;
      }
      if (totalBytesRead !== length) {
        throw new Error(
          `Codex transcript changed during bounded read: expected ${length} bytes, read ${totalBytesRead}`,
        );
      }
      return buffer;
    } finally {
      await handle.close();
    }
  }

  /**
   * Recursively find all Codex rollout files in a directory.
   */
  private async findJsonlFiles(
    dir: string,
    metrics?: CodexSessionReaderScanMetrics,
  ): Promise<string[]> {
    return findCodexRolloutFiles(dir, metrics);
  }

  /**
   * Read session metadata from the first line of a file.
   */
  private readSessionMeta(
    filePath: string,
    options?: CodexScanOptions,
    metrics?: Pick<CodexSessionReaderScanMetrics, "discovery">,
    freshHeader = false,
  ): Promise<CodexSessionFile | null> {
    return readCodexSessionFile({
      sessionsDir: this.sessionsDir,
      filePath,
      ...(!freshHeader && this.discoveryIndex
        ? { discoveryIndex: this.discoveryIndex }
        : {}),
      ...(options?.activeAfterMs !== undefined
        ? { activeAfterMs: options.activeAfterMs }
        : {}),
      ...(metrics ? { metrics: metrics.discovery } : {}),
    });
  }
}
