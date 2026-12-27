import { readConversationRows } from "./conversation-rows.js";
import type { ConversationRowQuery } from "./conversation-row-types.js";
import { ClaudeGatewayProvider } from "../sdk/providers/claude-gateway.js";
import { ClaudeOllamaProvider } from "../sdk/providers/claude-ollama.js";
import { DurableClaudeSourceIndex } from "./claude-durable-index.js";
import { ClaudeProjectionChangedError } from "./claude-source-index.js";
import {
  readTranscriptFile,
  TranscriptAppendMismatchError,
} from "./transcript-ingestion.js";
import { withAskQuestions } from "./claude-ask-questions.js";
import { projectClaudeSummary } from "./claude-summary-projection.js";
import {
  type ClaudeFullReadReason,
  warnClaudeFullReadFallback,
} from "./full-read-fallback.js";
import { readIssueTextBatch } from "./issue-text-reader.js";
import type { IssueReadOptions } from "./issue-text-types.js";
import { randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, open, readdir, realpath, stat } from "node:fs/promises";
import { iterateJsonlLines } from "../utils/jsonl.js";
import { dirname, join } from "node:path";
import { resolveNativeSessionRef } from "./SessionIdentityStore.js";
import { createClaudeChildSource } from "./claude-child-source.js";
import type { NativeSessionRef } from "@yep-anywhere/shared";
import {
  type AgentStatus,
  type ClaudeProviderName,
  type ProviderChildSessionSummary,
  type ProviderName,
  type UrlProjectId,
  getModelContextWindow,
} from "@yep-anywhere/shared";
import type {
  ContentBlock,
  Message,
  SessionSummary,
} from "../supervisor/types.js";
import type {
  CurrentBranchWalk,
  GetSessionOptions,
  GetSessionSummaryOptions,
  ISessionReader,
  LoadedSession,
  RewindBoundRead,
} from "./types.js";
import { sortProviderChildSessions } from "./types.js";

// Re-export interface types
export type { GetSessionOptions } from "./types.js";

import {
  type ClaudeSessionEntry,
  getMessageContent,
  isConversationEntry,
} from "@yep-anywhere/shared";
import { withoutTrimFacts } from "@yep-anywhere/shared/transcript/trimFacts";
import { readClaudeLatestAgentExcerpt } from "./latest-agent-excerpt.js";
import { walkClaudeBranchTail } from "./claude-branch-tail.js";
import { readClaudeTailRewindBound } from "./claude-rewind-bound.js";
import { claudeChildTranscriptStatus } from "./claude-child-status.js";
import { isAgentId } from "./agent-id.js";
import { readClaudeAgentHeader } from "./claude-agent-header.js";
import { readRegularFile } from "../utils/regularFile.js";
import { collectVisibleClaudeEntries } from "./claude-messages.js";
import {
  lastAgentExcerptFromState,
  readClaudeSessionSummary,
} from "./claude-summary.js";
import {
  type ClaudeTranscriptSnapshot,
  type ClaudeTranscriptCache,
  claudeTranscriptCache,
} from "./claude-transcript-cache.js";
import { SummaryParserClient } from "./summary-parser-worker-client.js";
import type {
  SummaryParserWorkerMode,
  SummaryParserWorkerRequest,
} from "./summary-parser-worker-protocol.js";

export interface ClaudeSessionReaderOptions {
  sessionDir: string;
  transcriptCache?: ClaudeTranscriptCache;
  /** Additional session dirs from cross-machine merged projects */
  additionalDirs?: string[];
  /** Optional context window resolver (from ModelInfoService) */
  getContextWindow?: (
    model: string | undefined,
    provider?: ProviderName,
  ) => number;
  /** Default-off child-process summary parser gate. */
  summaryParserWorkerMode?: SummaryParserWorkerMode;
  /** Test/diagnostic injection for the summary parser worker client. */
  summaryParserClient?: SummaryParserClient;
}

/**
 * Agent session content returned by getAgentSession.
 * Uses the server's Message type (loosely-typed JSONL pass-through).
 */
export interface AgentSession {
  messages: Message[];
  status: AgentStatus;
  statusFromTranscript?: true;
  /** Agent type from meta.json (SDK 0.2.76+), e.g. "Explore", "Plan" */
  agentType?: string;
  /** Provider description of the delegated task. */
  description?: string;
  /** Nesting depth reported by the provider. */
  spawnDepth?: number;
}

/**
 * Mapping of toolUseId to agentId.
 * Used to find agent sessions for pending Tasks on page reload.
 */
export interface AgentMapping {
  toolUseId: string;
  agentId: string;
  /** Agent type from meta.json (SDK 0.2.76+), e.g. "Explore", "Plan" */
  agentType?: string;
  /** Provider description of the delegated task. */
  description?: string;
  /** Nesting depth reported by the provider. */
  spawnDepth?: number;
}

interface AgentMeta {
  agentType?: string;
  description?: string;
  toolUseId?: string;
  spawnDepth?: number;
}

function localModelProvider() {
  return ClaudeGatewayProvider.isConfigured() &&
    !ClaudeOllamaProvider.isExplicitlyConfigured()
    ? "claude-gateway"
    : "claude-ollama";
}

/**
 * Claude-specific session reader for Claude Code JSONL files.
 *
 * Handles Claude's DAG-based conversation structure with parentUuid,
 * agent sessions, orphaned tool detection, and context window tracking.
 */
export class ClaudeSessionReader implements ISessionReader {
  private retired = false;
  private readonly transcriptCache: ClaudeTranscriptCache;
  private retirementListeners = new Set<() => void>();
  private allSessionDirs: string[];
  private resolveContextWindow: (
    model: string | undefined,
    provider?: ProviderName,
  ) => number;
  private summaryParserWorkerMode: SummaryParserWorkerMode;
  private summaryParserClient?: SummaryParserClient;

  constructor(options: ClaudeSessionReaderOptions) {
    this.transcriptCache = options.transcriptCache ?? claudeTranscriptCache;
    this.allSessionDirs = [
      options.sessionDir,
      ...(options.additionalDirs ?? []),
    ];
    this.resolveContextWindow =
      options.getContextWindow ?? getModelContextWindow;
    this.summaryParserWorkerMode = options.summaryParserWorkerMode ?? "off";
    this.summaryParserClient = options.summaryParserClient;
  }

  async close(): Promise<void> {
    if (!this.retired) {
      this.retired = true;
      for (const listener of this.retirementListeners) listener();
      this.retirementListeners.clear();
    }
    const client = this.summaryParserClient;
    this.summaryParserClient = undefined;
    await client?.close();
  }

  async listSessions(projectId: UrlProjectId): Promise<SessionSummary[]> {
    const summaries: SessionSummary[] = [];
    const seenIds = new Set<string>();

    for (const dir of this.allSessionDirs) {
      try {
        const files = await readdir(dir);
        // Filter out agent-* files (internal subagent warmup sessions)
        const jsonlFiles = files.filter(
          (f) => f.endsWith(".jsonl") && !f.startsWith("agent-"),
        );

        for (const file of jsonlFiles) {
          const sessionId = file.replace(".jsonl", "");
          if (seenIds.has(sessionId)) continue;
          seenIds.add(sessionId);
          const summary = await this.getSessionSummaryFromDir(
            dir,
            sessionId,
            projectId,
          );
          if (summary) {
            summaries.push(summary);
          }
        }
      } catch {
        // Directory doesn't exist or not readable — continue to next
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
    for (const dir of this.allSessionDirs) {
      const result = await this.getSessionSummaryFromDir(
        dir,
        sessionId,
        projectId,
        options,
      );
      if (result) return result;
    }
    return null;
  }

  /** Summary from an already-parsed transcript snapshot (no file re-read). */
  private summaryFromSnapshot(
    snapshot: ClaudeTranscriptSnapshot,
    filePath: string,
    sessionId: string,
    projectId: UrlProjectId,
    options?: GetSessionSummaryOptions,
  ): SessionSummary | null {
    if (snapshot.summaryState.metrics.parsedEntries === 0) return null;
    return projectClaudeSummary(snapshot.summaryState, {
      filePath,
      stats: snapshot.stats,
      sessionId,
      projectId,
      resolveContextWindow: this.resolveContextWindow,
      localModelProvider: localModelProvider(),
      includeCompactionSafetyMargin:
        options?.contextUsageMode === "manual-compaction",
    });
  }

  private async getSessionSummaryFromDir(
    dir: string,
    sessionId: string,
    projectId: UrlProjectId,
    options?: GetSessionSummaryOptions,
  ): Promise<SessionSummary | null> {
    const filePath = join(dir, `${sessionId}.jsonl`);
    return withAskQuestions(
      filePath,
      await this.parseSummaryAt(filePath, sessionId, projectId, options),
    );
  }

  private async parseSummaryAt(
    filePath: string,
    sessionId: string,
    projectId: UrlProjectId,
    options?: GetSessionSummaryOptions,
  ): Promise<SessionSummary | null> {
    try {
      // A warm transcript cache entry (detail-loaded session) revalidates
      // incrementally; summary-only callers never populate the cache.
      const cached = await this.transcriptCache.peek(filePath);
      if (cached) {
        return this.summaryFromSnapshot(
          cached,
          filePath,
          sessionId,
          projectId,
          options,
        );
      }

      const stats = await stat(filePath);
      const localProvider = localModelProvider();
      const inProcessParser = () =>
        readClaudeSessionSummary({
          filePath,
          stats,
          sessionId,
          projectId,
          resolveContextWindow: this.resolveContextWindow,
          localModelProvider: localProvider,
          includeCompactionSafetyMargin:
            options?.contextUsageMode === "manual-compaction",
        });

      if (
        this.summaryParserWorkerMode === "off" ||
        options?.contextUsageMode === "manual-compaction"
      ) {
        return await inProcessParser();
      }

      const request: SummaryParserWorkerRequest = {
        type: "parse",
        requestId: randomUUID(),
        provider: "claude",
        filePath,
        sessionId,
        projectId,
        stats: {
          size: Number(stats.size),
          mtimeMs: Number(stats.mtimeMs),
          mtimeIso: stats.mtime.toISOString(),
        },
        sourceHints: {
          claude: {
            sessionDir: dirname(filePath),
            localModelProvider: localProvider,
          },
        },
      };
      const result = await this.getSummaryParserClient().parse(
        request,
        inProcessParser,
      );
      return result.summary;
    } catch {
      return null;
    }
  }

  private getSummaryParserClient(): SummaryParserClient {
    this.summaryParserClient ??= new SummaryParserClient({
      mode: this.summaryParserWorkerMode,
    });
    return this.summaryParserClient;
  }

  /**
   * Absolute path to a session's `.jsonl`, or null if no on-disk file exists.
   * Claude sessions are `<sessionDir>/<sessionId>.jsonl`; a project can map to
   * more than one session dir (alias/encoding), so probe each candidate.
   */
  async readIssueTextBatch(sessionId: string, options: IssueReadOptions) {
    const path = await this.getSessionFilePath(sessionId);
    if (!path) throw new Error("Session source unavailable");
    return readIssueTextBatch("claude", [{ path }], options);
  }

  async readConversationRows(sessionId: string, options: ConversationRowQuery) {
    const path = await this.getSessionFilePath(sessionId);
    if (!path) throw new Error("Session source unavailable");
    return readConversationRows("claude", [{ path }], options);
  }

  async getSessionFilePath(sessionId: string): Promise<string | null> {
    for (const dir of this.allSessionDirs) {
      const filePath = join(dir, `${sessionId}.jsonl`);
      try {
        const stats = await stat(filePath);
        if (stats.isFile()) return filePath;
      } catch {
        // Try the next candidate directory.
      }
    }
    return null;
  }

  async getNativeSessionRef(
    sessionId: import("@yep-anywhere/shared").NativeSessionId,
  ) {
    const file = await this.getSessionFilePath(sessionId);
    return file
      ? resolveNativeSessionRef("claude", dirname(file), sessionId)
      : null;
  }

  async getSession(
    sessionId: string,
    projectId: UrlProjectId,
    afterMessageId?: string,
    options?: GetSessionOptions,
  ): Promise<LoadedSession | null> {
    return this.readSession(sessionId, projectId, afterMessageId, options);
  }

  /** `changedFrom` is set when retrying a window whose source changed. */
  private async readSession(
    sessionId: string,
    projectId: UrlProjectId,
    afterMessageId?: string,
    _options?: GetSessionOptions,
    changedFrom?: Stats,
  ): Promise<LoadedSession | null> {
    // Find the session file across all dirs
    const filePath = await this.findSessionFile(sessionId);
    if (!filePath) return null;

    let fallbackReason: ClaudeFullReadReason | undefined;
    if (_options?.tailCompactions && _options.tailCompactions > 0) {
      const indexed = await this.transcriptCache.loadIndexed(
        filePath,
        _options.rewindRecords ?? [],
        changedFrom,
      );
      if (indexed?.sourceIndex) {
        let projected: Awaited<
          ReturnType<NonNullable<typeof indexed.sourceIndex>["window"]>
        >;
        try {
          projected = await indexed.sourceIndex.window(filePath, {
            compactions: _options.tailCompactions,
            generation: indexed.sourceGeneration!,
            afterMessageId,
            beforeMessageId: _options.beforeMessageId,
            includeLateDeliveries: _options.includeLateDeliveries,
            rewindRecords: _options.rewindRecords,
            maxBytes: this.transcriptCache.budgetBytes(),
            fence: indexed.appendFence,
          });
        } catch (error) {
          if (error instanceof ClaudeProjectionChangedError) {
            if (indexed.sourceIndex instanceof DurableClaudeSourceIndex)
              this.transcriptCache.invalidateIndexed(
                filePath,
                indexed.sourceIndex,
              );
            return this.readSession(
              sessionId,
              projectId,
              afterMessageId,
              _options,
              changedFrom,
            );
          }
          if (!(error instanceof TranscriptAppendMismatchError)) throw error;
          this.transcriptCache.invalidateIndexed(filePath, indexed.sourceIndex);
          return this.readSession(
            sessionId,
            projectId,
            afterMessageId,
            _options,
            indexed.stats,
          );
        }
        await this.transcriptCache.accountIndexedWindow(
          filePath,
          indexed.sourceIndex,
        );
        if (projected) {
          const summary = await withAskQuestions(
            filePath,
            this.summaryFromSnapshot(indexed, filePath, sessionId, projectId),
          );
          if (!summary) return null;
          return {
            summary,
            transcriptSnapshotUpdatedAt: indexed.stats.mtime.toISOString(),
            projectedMessages: projected.messages,
            projectionTotals: projected.totals,
            ...(indexed.sourceIndex instanceof DurableClaudeSourceIndex
              ? { harnessHistorySource: indexed.sourceIndex.historyEvidence }
              : { harnessHistoryRows: new WeakRef(indexed.entries) }),
            committedEntries: indexed.committedEntries,
            transcriptSourceVersion: {
              id: JSON.stringify([indexed.stats.dev, indexed.stats.ino]),
              size: indexed.stats.size,
              mtime: indexed.stats.mtimeMs,
              ctime: indexed.stats.ctimeMs,
            },
            ...(!afterMessageId
              ? {
                  readWindow: {
                    kind: "indexed-selection" as const,
                    omittedPrefix: projected.omitted,
                    before: !!_options.beforeMessageId,
                  },
                }
              : {}),
            data: {
              provider: summary.provider as ClaudeProviderName,
              session: { messages: projected.entries },
            },
          };
        }
        fallbackReason = "window_unavailable";
      } else if (this.transcriptCache.budgetBytes() <= 0) {
        fallbackReason = "index_disabled";
      }
    }

    // One cached parse serves both the summary and the message list; the
    // previous shape read and parsed the full file twice per request.
    const loadStartedAt = performance.now();
    const snapshot = await this.transcriptCache.load(filePath);
    if (!snapshot) return null;
    if (fallbackReason)
      warnClaudeFullReadFallback({
        sessionId,
        reason: fallbackReason,
        fileSize: snapshot.stats.size,
        durationMs: performance.now() - loadStartedAt,
      });

    const summary = await withAskQuestions(
      filePath,
      this.summaryFromSnapshot(snapshot, filePath, sessionId, projectId),
    );
    if (!summary) return null;

    const rawMessages = snapshot.entries;

    // Filter messages for incremental fetching if needed
    // Note: Raw messages might not have UUIDs if they are old format or haven't been normalized.
    // But typically they do.
    let finalMessages = rawMessages;
    let committedEntries = snapshot.committedEntries;
    if (afterMessageId && !_options?.tailCompactions) {
      const afterIndex = rawMessages.findIndex(
        (m) => "uuid" in m && m.uuid === afterMessageId,
      );
      if (afterIndex !== -1) {
        finalMessages = rawMessages.slice(afterIndex + 1);
        committedEntries = Math.max(0, committedEntries - afterIndex - 1);
      }
    }

    return {
      summary,
      transcriptSnapshotUpdatedAt: snapshot.stats.mtime.toISOString(),
      committedEntries,
      transcriptSourceVersion: {
        id: JSON.stringify([snapshot.stats.dev, snapshot.stats.ino]),
        size: snapshot.stats.size,
        mtime: snapshot.stats.mtimeMs,
        ctime: snapshot.stats.ctimeMs,
      },
      data: {
        provider: summary.provider as ClaudeProviderName,
        session: {
          messages: finalMessages,
        },
      },
    };
  }

  /**
   * Get agent session content for lazy-loading completed Tasks/Agents.
   *
   * Agent JSONL files are stored at:
   * - Current SDK: {sessionDir}/{parentSessionId}/subagents/agent-{agentId}.jsonl
   * - SDK 0.2.76+: {sessionDir}/subagents/agent-{agentId}.jsonl
   * - Legacy: {sessionDir}/agent-{agentId}.jsonl
   *
   * @param agentId - The agent session ID (used as filename: agent-{agentId}.jsonl)
   * @returns Agent session with messages and inferred status
   */
  async getAgentSession(
    agentId: string,
    parentSessionId?: string,
  ): Promise<AgentSession> {
    try {
      const file = await this.readAgentFile(agentId, parentSessionId);
      const trimmed = file?.content.trim();
      if (!file || !trimmed) {
        return { messages: [], status: "pending" };
      }

      const lines = trimmed.split("\n");
      const rawMessages: ClaudeSessionEntry[] = [];

      for (const line of lines) {
        try {
          rawMessages.push(JSON.parse(line) as ClaudeSessionEntry);
        } catch {
          // Skip malformed lines
        }
      }

      const { entries, orphanedToolUses } = collectVisibleClaudeEntries(
        rawMessages,
        { includeOrphans: false },
      );

      const messages: Message[] = entries.map((raw, index) =>
        this.convertMessage(raw, index, orphanedToolUses),
      );

      const status = claudeChildTranscriptStatus(entries);

      // Read agent metadata (agentType from meta.json, SDK 0.2.76+)
      const meta = await this.readAgentMeta(file.path);

      return { messages, status, statusFromTranscript: true, ...meta };
    } catch {
      // File doesn't exist or not readable - agent is pending
      return { messages: [], status: "pending" };
    }
  }

  /**
   * Get mappings of toolUseId → agentId for all agent files in the session directory.
   *
   * This is used to find agent sessions for pending Tasks/Agents on page reload.
   * Scans agent-*.jsonl files in both:
   * - {sessionDir}/{parentSessionId}/subagents/ (current SDK)
   * - {sessionDir}/subagents/ (SDK 0.2.76+)
   * - {sessionDir}/ (legacy)
   *
   * For legacy sessions, extracts parent_tool_use_id from first few lines.
   * For current SDK sessions, parent_tool_use_id is no longer present in
   * subagent messages; the metadata sidecar carries the launch tool call ID.
   *
   * @returns Array of toolUseId → agentId mappings
   */
  async getAgentMappings(parentSessionId?: string): Promise<AgentMapping[]> {
    if (this.retired) return [];
    const mappings: AgentMapping[] = [];
    const seenAgentIds = new Set<string>();

    for (const { dir, needsParent } of await this.getAgentDirectories(
      parentSessionId,
    )) {
      try {
        const files = await readdir(dir);
        const agentFiles = files.filter(
          (f) => f.startsWith("agent-") && f.endsWith(".jsonl"),
        );

        for (const file of agentFiles) {
          if (this.retired) return [];
          // Extract agentId from filename: agent-{agentId}.jsonl
          const agentId = file.slice(6, -6); // Remove "agent-" prefix and ".jsonl" suffix
          if (seenAgentIds.has(agentId)) continue;
          const filePath = join(dir, file);

          try {
            if (!(await lstat(filePath)).isFile()) continue;
            const meta = await this.readAgentMeta(filePath);
            if (this.retired) return [];
            // Current SDK launch anchors are durable sidecar metadata. The
            // transcript can still be empty, huge or temporarily unreadable.
            if (meta.toolUseId && needsParent === undefined) {
              seenAgentIds.add(agentId);
              mappings.push({ ...meta, toolUseId: meta.toolUseId, agentId });
              continue;
            }
            const header = await readClaudeAgentHeader(
              iterateJsonlLines(filePath),
            );
            if (this.retired) return [];
            if (needsParent !== undefined && header.sessionId !== needsParent)
              continue;
            seenAgentIds.add(agentId);
            if (!header.hasContent) continue;
            // Current SDK metadata carries the launch tool call ID. Older
            // sidecars did not, so keep the agent-ID fallback for those files.
            mappings.push({
              ...meta,
              toolUseId: meta.toolUseId ?? header.parentToolUseId ?? agentId,
              agentId,
            });
          } catch {
            // Skip unreadable files
          }
        }
      } catch {
        // Directory doesn't exist or not readable
      }
    }

    return mappings;
  }

  async listProviderChildSessions(
    parentSessionId: string,
  ): Promise<ProviderChildSessionSummary[]> {
    const children: ProviderChildSessionSummary[] = [];
    const seenAgentIds = new Set<string>();

    for (const { dir: childDir, needsParent } of await this.getAgentDirectories(
      parentSessionId,
    )) {
      if (needsParent !== undefined) continue;
      let files: string[];
      try {
        files = await readdir(childDir);
      } catch {
        continue;
      }

      for (const file of files) {
        if (!file.startsWith("agent-") || !file.endsWith(".jsonl")) {
          continue;
        }
        const agentId = file.slice(6, -6);
        if (seenAgentIds.has(agentId)) continue;

        const filePath = join(childDir, file);
        try {
          const [fileStat, meta] = await Promise.all([
            lstat(filePath),
            this.readAgentMeta(filePath),
          ]);
          if (!fileStat.isFile()) continue;
          seenAgentIds.add(agentId);
          children.push({
            id: agentId,
            parentSessionId,
            ...(meta.description && { title: meta.description }),
            ...(meta.agentType && { agentType: meta.agentType }),
            ...(meta.toolUseId && { toolUseId: meta.toolUseId }),
            ...(meta.spawnDepth !== undefined && {
              spawnDepth: meta.spawnDepth,
            }),
            updatedAt: fileStat.mtime.toISOString(),
          });
        } catch {
          // The child disappeared or became unreadable during enumeration.
        }
      }
    }

    return sortProviderChildSessions(children);
  }

  getProviderChildSource(parent: NativeSessionRef) {
    if (parent.family !== "claude") return undefined;
    return createClaudeChildSource({
      owner: this,
      parent,
      roots: this.allSessionDirs,
      isRetired: () => this.retired,
      onRetire: (listener) => {
        this.retirementListeners.add(listener);
        return () => this.retirementListeners.delete(listener);
      },
    });
  }

  /**
   * Read provider child metadata from the JSON sidecar when available.
   */
  private async readAgentMeta(agentFilePath: string): Promise<AgentMeta> {
    const metaPath = agentFilePath.replace(/\.jsonl$/, ".meta.json");
    try {
      const before = await lstat(metaPath);
      if (!before.isFile() || before.size > 65536) return {};
      const file = await open(
        metaPath,
        constants.O_RDONLY |
          (process.platform === "win32"
            ? 0
            : constants.O_NOFOLLOW | constants.O_NONBLOCK),
      );
      let raw: string;
      try {
        const opened = await file.stat();
        if (
          !opened.isFile() ||
          opened.dev !== before.dev ||
          opened.ino !== before.ino ||
          opened.size !== before.size ||
          opened.mtimeMs !== before.mtimeMs ||
          opened.ctimeMs !== before.ctimeMs
        )
          return {};
        const buffer = Buffer.alloc(before.size + 1);
        const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
        const after = await file.stat();
        if (
          bytesRead !== before.size ||
          after.size !== before.size ||
          after.mtimeMs !== before.mtimeMs ||
          after.ctimeMs !== before.ctimeMs
        )
          return {};
        raw = buffer.subarray(0, bytesRead).toString("utf8");
      } finally {
        await file.close();
      }
      const meta = JSON.parse(raw) as Record<string, unknown>;
      return {
        ...(typeof meta.agentType === "string" && {
          agentType: meta.agentType,
        }),
        ...(typeof meta.description === "string" && {
          description: meta.description,
        }),
        ...(typeof meta.toolUseId === "string" && {
          toolUseId: meta.toolUseId,
        }),
        ...(typeof meta.spawnDepth === "number" && {
          spawnDepth: meta.spawnDepth,
        }),
      };
    } catch {
      return {};
    }
  }

  /**
   * Resolved directories for provider child transcripts, newest layout first.
   * A parent's own directory proves whose children it holds, so a directory
   * that is itself a link, perhaps to another parent's, is left out. The
   * project-level directories of older SDK layouts mix every session's, so
   * with a parent given, a file there counts only when its records name that
   * parent.
   */
  private async getAgentDirectories(
    parentSessionId?: string,
  ): Promise<{ dir: string; needsParent?: string }[]> {
    if (parentSessionId !== undefined && !isAgentId(parentSessionId)) return [];
    const resolve = (path: string) => realpath(path).catch(() => null);
    const roots = await Promise.all(this.allSessionDirs.map(resolve));
    const candidates = [...new Set(roots)].flatMap((root) =>
      root === null
        ? []
        : [
            ...(parentSessionId
              ? [{ dir: join(root, parentSessionId, "subagents") }]
              : []),
            { dir: join(root, "subagents"), needsParent: parentSessionId },
            { dir: root, needsParent: parentSessionId },
          ],
    );
    const resolved = await Promise.all(
      candidates.map(({ dir }) => resolve(dir)),
    );
    return candidates.filter(({ dir }, index) => resolved[index] === dir);
  }

  /**
   * A child's transcript, newest layout first. Both ids must be single path
   * segments and the file a regular one, not a link, so neither reaches
   * another parent's child or another project. The content returned is what
   * was checked.
   */
  private async readAgentFile(
    agentId: string,
    parentSessionId?: string,
  ): Promise<{ path: string; content: string } | null> {
    if (!isAgentId(agentId)) return null;
    for (const { dir, needsParent } of await this.getAgentDirectories(
      parentSessionId,
    )) {
      const path = join(dir, `agent-${agentId}.jsonl`);
      const file = await lstat(path).catch(() => null);
      if (!file?.isFile()) continue;
      const content = (await readRegularFile(path))?.toString("utf8");
      if (content === undefined) continue;
      if (
        needsParent !== undefined &&
        (await readClaudeAgentHeader(content.split("\n"))).sessionId !==
          needsParent
      )
        continue;
      return { path, content };
    }
    return null;
  }

  /** Find the session file across all session dirs, returning the first match. */
  private async findSessionFile(sessionId: string): Promise<string | null> {
    for (const dir of this.allSessionDirs) {
      const candidate = join(dir, `${sessionId}.jsonl`);
      try {
        await stat(candidate);
        return candidate;
      } catch {
        // Not in this dir
      }
    }
    return null;
  }

  /**
   * Fast, on-demand recompute of the hover-card excerpt for a non-running
   * session: scan raw lines backward from the end within a byte budget,
   * skipping the full parse + DAG build the summary path does. Approximates
   * the active branch (a post-rewind dead branch could win), which is
   * acceptable for a preview. Used to refresh a stale preview on focus/hover.
   * See topics/session-hovercard-recent-activity.md.
   */
  async getLastAgentExcerpt(sessionId: string): Promise<string | undefined> {
    const filePath = await this.findSessionFile(sessionId);
    if (!filePath) return undefined;
    // A warm transcript avoids re-reading the file and yields the same
    // active-branch excerpt the summary path computes.
    const cached = await this.transcriptCache.peek(filePath);
    if (cached && cached.summaryState.metrics.parsedEntries > 0) {
      const excerpt = lastAgentExcerptFromState(cached.summaryState);
      if (excerpt) return excerpt;
    }
    return readClaudeLatestAgentExcerpt(filePath);
  }

  /** Bounded rewind-bound read; see `sessions/claude-rewind-bound.ts`. */
  async readRewindBound(sessionId: string): Promise<RewindBoundRead> {
    // The same lookup `getSession` uses, so both read one file.
    const filePath = await this.findSessionFile(sessionId);
    return filePath ? readClaudeTailRewindBound(filePath) : "absent";
  }

  /** Bounded current-branch walk; see `sessions/claude-branch-tail.ts`. */
  async walkCurrentBranch(
    sessionId: string,
    visit: (row: ClaudeSessionEntry) => boolean,
    options?: Pick<GetSessionOptions, "rewindRecords">,
  ): Promise<CurrentBranchWalk> {
    const filePath = await this.findSessionFile(sessionId);
    if (!filePath) return "absent";
    try {
      // An unseen transcript is read whole here, to build the index that the
      // next detail read uses too.
      const indexed = await this.transcriptCache.loadIndexed(
        filePath,
        options?.rewindRecords ?? [],
      );
      const index = indexed?.sourceIndex;
      const fence = indexed?.appendFence;
      if (!index || !fence) return { unknown: "index_unavailable" };
      const { size } = indexed.stats;
      const indexMoved = () => index.generation !== indexed.sourceGeneration;
      if (indexMoved()) return { unknown: "source_changed" };
      const tip = index.certifiedTip();
      if (tip === undefined) return { unknown: "tip_uncertified" };
      const walk = await walkClaudeBranchTail(filePath, {
        endByte: size,
        tip,
        isOnCurrentBranch: (uuid) => index.isOnCurrentBranch(uuid),
        visit,
      }).catch((error: unknown) => ({ unknown: "error" as const, error }));
      // Whatever the walk made of them, its rows must still be the indexed
      // version's: this rejects with a mismatch when they are not.
      await readTranscriptFile(filePath, size, 0, () => null, fence);
      return indexMoved() ? { unknown: "source_changed" } : walk;
    } catch (error) {
      return error instanceof TranscriptAppendMismatchError
        ? { unknown: "source_changed" }
        : { unknown: "error", error };
    }
  }

  /**
   * Get session summary only if the file has changed since the cached values.
   * Used by SessionIndexService for cache invalidation.
   *
   * @param sessionId - The session ID
   * @param projectId - The project ID
   * @param cachedMtime - The mtime (ms since epoch) from the cache
   * @param cachedSize - The file size (bytes) from the cache
   * @returns Summary with file stats if changed, null if unchanged
   */
  async getSessionSummaryIfChanged(
    sessionId: string,
    projectId: UrlProjectId,
    cachedMtime: number,
    cachedSize: number,
  ): Promise<{ summary: SessionSummary; mtime: number; size: number } | null> {
    const filePath = await this.findSessionFile(sessionId);
    if (!filePath) return null;

    try {
      const stats = await stat(filePath);
      const mtime = stats.mtimeMs;
      const size = stats.size;

      // If mtime and size match cached values, return null (no change)
      if (mtime === cachedMtime && size === cachedSize) {
        return null;
      }

      // Otherwise parse the file and return { summary, mtime, size }
      const summary = await this.getSessionSummary(sessionId, projectId);
      if (!summary) return null;

      return { summary, mtime, size };
    } catch {
      return null; // File doesn't exist or error
    }
  }

  /**
   * Convert a raw JSONL message to our Message format.
   *
   * We pass through all JSONL fields except the ones YA's own trimming owns.
   * This preserves debugging info, DAG structure, and metadata.
   * The only transformation is:
   * - Normalize content blocks (pass through all fields)
   * - Add computed orphanedToolUseIds
   */
  private convertMessage(
    raw: ClaudeSessionEntry,
    _index: number,
    orphanedToolUses: Set<string> = new Set(),
  ): Message {
    // Normalize content blocks - pass through all fields
    let content: string | ContentBlock[] | undefined;
    const rawContent = getMessageContent(raw);
    if (typeof rawContent === "string") {
      content = rawContent;
    } else if (Array.isArray(rawContent)) {
      // Pass through all fields from each content block
      // Filter out string items (which can appear in user message content)
      content = rawContent
        .filter((block) => typeof block !== "string")
        .map((block) => ({ ...(block as object) })) as ContentBlock[];
    }

    // Build message by spreading all raw fields, then override with normalized values
    // Use type assertion since we're converting to a looser Message type
    const rawAny = raw as Record<string, unknown>;
    const message: Message = {
      ...rawAny,
      // Include normalized content if message had content
      ...(isConversationEntry(raw) && {
        message: {
          ...(raw.message as Record<string, unknown>),
          ...(content !== undefined && { content }),
        },
      }),
      // Ensure type is set
      type: raw.type,
    };

    // Identify orphaned tool_use IDs in this message's content
    if (Array.isArray(content)) {
      const orphanedIds = content
        .filter(
          (b): b is ContentBlock & { id: string } =>
            b.type === "tool_use" &&
            typeof b.id === "string" &&
            orphanedToolUses.has(b.id),
        )
        .map((b) => b.id);

      if (orphanedIds.length > 0) {
        message.orphanedToolUseIds = orphanedIds;
      }
    }

    return withoutTrimFacts(message);
  }
}
