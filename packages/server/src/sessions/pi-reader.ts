/**
 * PiSessionReader — durable transcript reader for pi sessions.
 *
 * pi persists each session as append-only JSONL at
 *   ~/.pi/agent/sessions/--<cwd with / → ->--/<ISO-ts>_<uuid>.jsonl
 * a v3 tree where every node carries `id` + `parentId` (/tree, /fork, /clone).
 * The live PiProvider streams turns via the Supervisor; this reader backs
 * reload / list / attach once that process is gone, so a YA server restart no
 * longer loses pi sessions. See topics/pi-provider.md § "Durable transcripts"
 * and tasks/033-pi-session-reader.md.
 *
 * The durable view is the active leaf's path to root (the last appended node
 * walked up via `parentId`), matching pi's /tree semantics rather than every
 * branch. Node → YA message mapping mirrors PiProvider.mapEvent: assistant
 * thinking/text/toolCall blocks, and `toolResult` nodes become a YA `user`
 * message carrying a `tool_result` block.
 *
 * pi sessions are keyed on disk by cwd, so — like Grok/OpenCode — this reader's
 * `projectPath` filter is the real project-membership test (see
 * provider-resolution.ts), and no native summary file exists: summaries are
 * derived from the parsed transcript.
 */

import { readConversationRows } from "./conversation-rows.js";
import type { ConversationRowQuery } from "./conversation-row-types.js";
import { resolveNativeSessionRef } from "./SessionIdentityStore.js";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type AgentStatus,
  getModelContextWindow,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import {
  type PiMessage,
  type PiSessionEntry,
  normalizePiTimestamp,
} from "@yep-anywhere/shared/pi-schema";
import {
  PI_SESSIONS_DIR,
  canonicalizeProjectPath,
  getProjectIdentityKey,
  readCwdFromSessionFile,
} from "../projects/paths.js";
import {
  piCompactionBoundary,
  piUserImageBlock,
} from "../sdk/providers/pi-event-mapping.js";
import {
  piEffortRetryNoticeText,
  readPiEffortRetryRecord,
} from "../sdk/providers/pi-effort-retry.js";
import {
  attachPiResultDetailToToolInput,
  attachPiToolResultImages,
  normalizePiTool,
  normalizePiToolResult,
  type PiToolState,
  stringifyPiToolResult,
} from "../sdk/providers/pi-tools.js";
import type {
  ContentBlock,
  ContextUsage,
  Message,
  SessionSummary,
} from "../supervisor/types.js";
import type {
  GetSessionOptions,
  ISessionReader,
  LoadedSession,
} from "./types.js";
import { readPiIssueTextBatch } from "./pi-issue-text.js";
import type { IssueReadOptions, IssueTextBatch } from "./issue-text-types.js";
import {
  isPiTranscriptNode,
  parsePiLine,
  piAssistantExtraText,
  piContentText,
  piInputMessageIds,
  piMessageId,
  piModelFromPath,
  piPromptTitle,
  piSummaryExcerpt,
  piUsageFromPath,
  type PiUsageEvidence,
  type PiTranscriptNode,
} from "./pi-transcript.js";
import { readPiTranscriptHead } from "./pi-transcript-head.js";
import {
  PI_SMALL_TRANSCRIPT_BYTES,
  piSourceVersion,
  piWindowSourceUnchanged,
  readPiAgentExcerpt,
  readPiTailWindow,
  type PiTailWindow,
} from "./pi-tail-window.js";
import {
  isUserTurn,
  sliceAfterMessageIdWithMatch,
  sliceAtCompactAndUserTurnBoundaries,
  sliceAtCompactBoundaries,
  sliceAtUserTurnBoundary,
} from "./pagination.js";
import { stampTurnIndexes } from "./turn-index.js";
import { getForkedSessionFile } from "./fork-discovery.js";
import { readFirstLine } from "../utils/jsonl.js";

export interface PiSessionReaderOptions {
  /** Override for testing (defaults to ~/.pi/agent/sessions) */
  sessionsDir?: string;
  /** Filter to sessions belonging to this exact cwd */
  projectPath?: string;
  getContextWindow?: (model: string | undefined) => number | undefined;
}

interface PiSessionInfo {
  /** Canonical durable id: the uuid in the filename (= session header id). */
  id: string;
  filePath: string;
  cwd: string;
  mtime: number;
  size: number;
  sourceVersion: string;
}

interface PiParsedSession {
  /**
   * Active path in chronological order: messages, compactions and effort
   * refusal entries.
   */
  messageNodes: PiTranscriptNode[];
  /** Header `cwd`. */
  cwd: string;
  /** Header timestamp (session creation), if present. */
  createdAt?: string;
  /** Latest model on the active path, as `provider/modelId` when known. */
  model: string | null;
}

interface PiPageSummary {
  model: string | null;
  usage: PiUsageEvidence | null;
  title: string | null;
  createdAt?: string;
}

const PI_DETAIL_HEAD_BYTES = 256 * 1024;

/** `<ISO-ts>_<uuid>.jsonl`: the uuid after the last "_" is the durable id. */
function piSessionIdFromFilename(filename: string): string | null {
  const match = filename.match(/_([^_/\\]+)\.jsonl$/);
  if (match?.[1]) return match[1];
  // Fall back to a bare <uuid>.jsonl if pi ever drops the ts prefix.
  const bare = filename.match(/([^_/\\]+)\.jsonl$/);
  return bare?.[1] ?? null;
}

const PI_SCAN_TTL_MS = 5000;
const PI_SCAN_CONCURRENCY = 16;

interface PiSessionsDirScan {
  startedAt: number;
  sessions: Promise<PiSessionInfo[]>;
  /** Last settled result by file path; reuses the header cwd of unchanged files. */
  byPath: Map<string, PiSessionInfo>;
}

/**
 * One enumeration per sessions directory, shared by every reader.
 *
 * Readers are per project, but pi stores every project's sessions under one
 * directory and only a file's header names its cwd. A per-reader walk made a
 * list over N projects open every session header on the host N times, one
 * await at a time, so its wall time scaled with event-loop delay rather than
 * I/O. Keys are configured sessions directories, so the map stays small.
 */
const piSessionsDirScans = new Map<string, PiSessionsDirScan>();

async function walkPiSessionsDir(
  sessionsDir: string,
  previous: Map<string, PiSessionInfo>,
): Promise<Map<string, PiSessionInfo>> {
  const found = new Map<string, PiSessionInfo>();
  let cwdDirs: string[];
  try {
    cwdDirs = await readdir(sessionsDir);
  } catch {
    return found;
  }
  const candidates: { id: string; filePath: string }[] = [];
  await Promise.all(
    cwdDirs.map(async (encoded) => {
      const cwdDir = join(sessionsDir, encoded);
      let files: string[];
      try {
        files = await readdir(cwdDir);
      } catch {
        return; // not a directory (stray file at the root)
      }
      for (const file of files) {
        if (!file.endsWith(".jsonl")) continue;
        const id = piSessionIdFromFilename(file);
        if (id) candidates.push({ id, filePath: join(cwdDir, file) });
      }
    }),
  );
  // Directory order, so a duplicated id resolves the same way on every walk.
  candidates.sort((a, b) => (a.filePath < b.filePath ? -1 : 1));

  const infos: (PiSessionInfo | undefined)[] = [];
  let next = 0;
  const worker = async () => {
    for (;;) {
      const index = next++;
      const candidate = candidates[index];
      if (!candidate) return;
      const { id, filePath } = candidate;
      // The file may vanish between readdir and stat.
      const st = await stat(filePath).catch(() => null);
      if (!st) continue;
      const sourceVersion = piSourceVersion(st);
      const known = previous.get(filePath);
      // cwd comes from the session header, the authoritative source — the
      // encoded directory name is lossy and not reliably reversible.
      const cwd =
        known?.sourceVersion === sourceVersion
          ? known.cwd
          : await readCwdFromSessionFile(filePath);
      if (!cwd) continue;
      infos[index] = {
        id,
        filePath,
        cwd,
        mtime: st.mtimeMs,
        size: st.size,
        sourceVersion,
      };
    }
  };
  await Promise.all(Array.from({ length: PI_SCAN_CONCURRENCY }, worker));
  for (const info of infos) if (info) found.set(info.filePath, info);
  return found;
}

/**
 * Every pi session under `sessionsDir`, at most `maxAgeMs` old. Callers that
 * must see a file written moments ago pass 0.
 */
function scanPiSessionsDir(
  sessionsDir: string,
  maxAgeMs = PI_SCAN_TTL_MS,
): Promise<PiSessionInfo[]> {
  const now = Date.now();
  const current = piSessionsDirScans.get(sessionsDir);
  if (current && now - current.startedAt < maxAgeMs) return current.sessions;
  const scan: PiSessionsDirScan = {
    startedAt: now,
    byPath: current?.byPath ?? new Map(),
    sessions: Promise.resolve([]),
  };
  scan.sessions = walkPiSessionsDir(sessionsDir, scan.byPath).then((found) => {
    scan.byPath = found;
    return [...found.values()];
  });
  piSessionsDirScans.set(sessionsDir, scan);
  return scan.sessions;
}

export class PiSessionReader implements ISessionReader {
  private closed = false;
  private sessionsDir: string;
  private projectPath?: string;
  private projectIdentityKey?: string;
  private readonly getContextWindow: PiSessionReaderOptions["getContextWindow"];

  /**
   * Parsed-transcript cache: one current version per file, LRU-bounded.
   * The previous `${filePath}:${mtime}` keying retained every obsolete
   * version of a growing session for the reader's lifetime.
   */
  private parseCache: Map<
    string,
    { sourceVersion: string; parsed: PiParsedSession }
  > = new Map();
  private static readonly PARSE_CACHE_MAX_FILES = 64;

  /** 128 recent page boundaries; offsets are usable only for that exact version. */
  private readonly pageStarts = new Map<
    string,
    { version: string; offset: number; summary: PiPageSummary }
  >();

  constructor(options: PiSessionReaderOptions = {}) {
    this.sessionsDir = options.sessionsDir ?? PI_SESSIONS_DIR;
    this.getContextWindow = options.getContextWindow;
    this.projectPath = options.projectPath
      ? canonicalizeProjectPath(options.projectPath)
      : undefined;
    this.projectIdentityKey = this.projectPath
      ? getProjectIdentityKey(this.projectPath)
      : undefined;
  }

  /** This reader's sessions: the shared directory scan narrowed to its project. */
  private async scanSessions(
    maxAgeMs = PI_SCAN_TTL_MS,
  ): Promise<PiSessionInfo[]> {
    if (this.closed) return [];
    const all = await scanPiSessionsDir(this.sessionsDir, maxAgeMs);
    if (this.closed) return [];
    const targetCwd = this.projectIdentityKey;
    const byId = new Map<string, PiSessionInfo>();
    for (const info of all) {
      if (targetCwd && getProjectIdentityKey(info.cwd) !== targetCwd) continue;
      byId.set(info.id, info);
    }
    return [...byId.values()];
  }

  private async findSessionInfo(
    sessionId: string,
  ): Promise<PiSessionInfo | undefined> {
    if (this.closed) return undefined;
    const forkPath = await getForkedSessionFile(
      "pi",
      sessionId,
      this.sessionsDir,
    );
    if (this.closed) return undefined;
    if (forkPath && piSessionIdFromFilename(basename(forkPath)) === sessionId) {
      try {
        const line = await readFirstLine(forkPath, 1024 * 1024);
        const header = line
          ? (JSON.parse(line) as PiSessionEntry | null)
          : null;
        if (
          header?.type === "session" &&
          header.id === sessionId &&
          typeof header.cwd === "string" &&
          (!this.projectIdentityKey ||
            getProjectIdentityKey(header.cwd) === this.projectIdentityKey)
        ) {
          const stats = await stat(forkPath);
          if (this.closed) return undefined;
          if (stats.isFile()) {
            const info = {
              id: sessionId,
              filePath: forkPath,
              cwd: header.cwd,
              mtime: stats.mtimeMs,
              size: stats.size,
              sourceVersion: piSourceVersion(stats),
            };
            return info;
          }
        }
        return undefined;
      } catch {
        // The provider may have removed or moved the file; use discovery.
      }
    }
    const find = async (maxAgeMs?: number) =>
      (await this.scanSessions(maxAgeMs)).find((s) => s.id === sessionId);
    // A session started moments ago can postdate the shared scan.
    const info = (await find()) ?? (await find(0));
    return info ? this.refreshSessionInfo(info) : undefined;
  }

  private async refreshSessionInfo(
    info: PiSessionInfo,
  ): Promise<PiSessionInfo | undefined> {
    if (this.closed) return undefined;
    const stats = await stat(info.filePath).catch(() => null);
    if (this.closed || !stats?.isFile()) return undefined;
    const current = {
      ...info,
      mtime: stats.mtimeMs,
      size: stats.size,
      sourceVersion: piSourceVersion(stats),
    };
    return current;
  }

  /** Parse a session file's active path, caching one exact physical version. */
  private async parseSession(
    info: PiSessionInfo,
  ): Promise<PiParsedSession | null> {
    if (this.closed) return null;
    const cached = this.parseCache.get(info.filePath);
    if (cached && cached.sourceVersion === info.sourceVersion) {
      // Refresh LRU recency by delete-and-reinsert (see lruCollections).
      this.parseCache.delete(info.filePath);
      this.parseCache.set(info.filePath, cached);
      return cached.parsed;
    }

    let raw: string;
    try {
      raw = await readFile(info.filePath, "utf-8");
    } catch {
      return null;
    }

    if (this.closed) return null;
    const nodes: PiSessionEntry[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const node = parsePiLine(line);
      if (node) nodes.push(node);
    }
    if (nodes.length === 0) return null;

    const header = nodes.find((n) => n.type === "session");
    const cwd = header?.cwd ?? info.cwd;
    if (typeof cwd !== "string") return null;
    if (
      this.projectIdentityKey &&
      getProjectIdentityKey(cwd) !== this.projectIdentityKey
    )
      return null;
    const createdAt = header?.timestamp;

    // Active leaf = last appended node; walk parentId to the root, then reverse
    // to chronological order. For a linear (unbranched) session this is every
    // node; forks/branches collapse to the saved active branch.
    const byId = new Map<string, PiSessionEntry>();
    for (const n of nodes) {
      if (n.id) byId.set(n.id, n);
    }
    const path: PiSessionEntry[] = [];
    const seen = new Set<string>();
    let cur = nodes.at(-1);
    while (cur?.id && !seen.has(cur.id)) {
      seen.add(cur.id);
      path.push(cur);
      cur =
        cur.type !== "session" && cur.parentId
          ? byId.get(cur.parentId)
          : undefined;
    }
    path.reverse();

    const messageNodes = path.filter(isPiTranscriptNode);
    const model = piModelFromPath(path);

    const parsed: PiParsedSession = { messageNodes, cwd, createdAt, model };
    this.parseCache.delete(info.filePath);
    this.parseCache.set(info.filePath, {
      sourceVersion: info.sourceVersion,
      parsed,
    });
    while (this.parseCache.size > PiSessionReader.PARSE_CACHE_MAX_FILES) {
      const oldest = this.parseCache.keys().next().value;
      if (oldest === undefined) break;
      this.parseCache.delete(oldest);
    }
    return parsed;
  }

  private userContent(
    content: Extract<PiMessage, { role: "user" }>["content"],
  ): string | ContentBlock[] {
    if (!Array.isArray(content)) return piContentText(content);
    const blocks: ContentBlock[] = [];
    let hasImage = false;
    for (const block of content) {
      if (block?.type === "text" && typeof block.text === "string") {
        blocks.push({ type: "text", text: block.text });
      } else if (
        block?.type === "image" &&
        typeof block.data === "string" &&
        block.data &&
        typeof block.mimeType === "string" &&
        block.mimeType.startsWith("image/")
      ) {
        blocks.push(piUserImageBlock(block.data, block.mimeType));
        hasImage = true;
      }
    }
    return hasImage ? blocks : piContentText(content);
  }

  private mapNode(
    node: {
      type?: string;
      id?: string;
      timestamp?: string;
      message?: unknown;
      data?: unknown;
      summary?: unknown;
      tokensBefore?: unknown;
    },
    index: number,
    toolStates: Map<string, PiToolState>,
  ): Message | null {
    const uuid = node.id ?? `pi-${index}`;
    if (node.type === "custom") {
      const record = readPiEffortRetryRecord(node.data);
      if (!record) return null;
      return {
        type: "assistant",
        uuid,
        timestamp: normalizePiTimestamp(node.timestamp),
        role: "assistant",
        message: {
          role: "assistant",
          content: piEffortRetryNoticeText(record, true),
        },
      };
    }
    if (node.type === "compaction") {
      if (
        typeof node.summary !== "string" ||
        typeof node.tokensBefore !== "number"
      ) {
        return null;
      }
      return piCompactionBoundary(
        uuid,
        normalizePiTimestamp(node.timestamp),
        node.summary,
        node.tokensBefore,
      );
    }
    const m = node.message as PiMessage | undefined;
    if (!m) return null;
    const timestamp = normalizePiTimestamp(node.timestamp, m.timestamp);
    const messageId = piMessageId(uuid, m);

    if (m.role === "user") {
      const inputMessageIds = piInputMessageIds(m);
      return {
        type: "user",
        uuid: messageId,
        ...(inputMessageIds ? { inputMessageIds } : {}),
        timestamp,
        role: "user",
        message: { role: "user", content: this.userContent(m.content) },
      };
    }

    if (m.role === "assistant") {
      const blocks: ContentBlock[] = [];
      let firstTool: { id: string; name: string; input: unknown } | undefined;
      if (Array.isArray(m.content)) {
        for (const b of m.content) {
          if (b?.type === "thinking" && typeof b.thinking === "string") {
            blocks.push({ type: "thinking", thinking: b.thinking });
          } else if (b?.type === "text" && typeof b.text === "string") {
            blocks.push({ type: "text", text: b.text });
          } else if (b?.type === "toolCall") {
            const id = String(b.id ?? "");
            const { name, input } = normalizePiTool(
              String(b.name ?? "tool"),
              b.arguments ?? {},
            );
            toolStates.set(id, { name, input });
            blocks.push({ type: "tool_use", id, name, input });
            if (!firstTool) firstTool = { id, name, input };
          }
        }
      }
      const extra = piAssistantExtraText(m);
      if (extra) blocks.push(extra);
      const message: Message = {
        type: "assistant",
        uuid: messageId,
        timestamp,
        role: "assistant",
        message: { role: "assistant", content: blocks },
      };
      if (firstTool) message.toolUse = firstTool;
      return message;
    }

    if (m.role === "toolResult") {
      const toolCallId = String(m.toolCallId ?? "");
      const state =
        toolStates.get(toolCallId) ??
        (() => {
          const normalized = normalizePiTool(m.toolName ?? "tool", {});
          return { name: normalized.name, input: normalized.input };
        })();
      const rawResult = { content: m.content, details: m.details };
      const isError = m.isError === true;
      attachPiResultDetailToToolInput(state.name, state.input, rawResult);
      const structured = normalizePiToolResult(
        state.name,
        rawResult,
        state.input,
        isError,
      );
      toolStates.delete(toolCallId);
      const result: Message = {
        type: "user",
        uuid: messageId,
        timestamp,
        role: "user",
        ...(structured !== undefined ? { toolUseResult: structured } : {}),
        message: {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: toolCallId,
              is_error: isError,
              content: stringifyPiToolResult(rawResult),
            },
          ],
        },
      };
      attachPiToolResultImages(result, rawResult);
      return result;
    }

    return null;
  }

  private buildMessages(parsed: PiParsedSession): Message[] {
    const messages: Message[] = [];
    const toolStates = new Map<string, PiToolState>();
    // A refusal record precedes the prompt it resent: YA's extension writes it
    // when it sets the refused turn aside, before YA sends the prompt again.
    // The live stream says so after the prompt, so place it there.
    let refusals: Message[] = [];
    parsed.messageNodes.forEach((node, index) => {
      const mapped = this.mapNode(node, index, toolStates);
      if (!mapped) return;
      if (node.type === "custom") {
        refusals.push(mapped);
        return;
      }
      // A compaction ends the retry interval even if the resend never arrived.
      if (node.type === "compaction") {
        messages.push(...refusals);
        refusals = [];
      }
      messages.push(mapped);
      if (node.type === "message" && node.message?.role === "user") {
        messages.push(...refusals);
        refusals = [];
      }
    });
    messages.push(...refusals);
    return messages;
  }

  private deriveTitle(messageNodes: PiTranscriptNode[]): string | null {
    const firstUser = messageNodes.find(
      (n) => n.type === "message" && n.message?.role === "user",
    );
    if (firstUser?.type !== "message") return null;
    return displayTitle(piPromptTitle(firstUser.message?.content));
  }

  private contextUsage(summary: PiPageSummary): ContextUsage | undefined {
    if (!summary.usage) return;
    const { inputTokens, output, cacheRead, cacheWrite } = summary.usage;
    const model = summary.usage.model ?? summary.model ?? undefined;
    const contextWindow =
      this.getContextWindow?.(model) ?? getModelContextWindow(model, "pi");
    return {
      inputTokens,
      percentage: Math.min(
        100,
        Math.round((inputTokens / contextWindow) * 100),
      ),
      contextWindow,
      ...(output > 0 ? { outputTokens: output } : {}),
      ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
      ...(cacheWrite > 0 ? { cacheCreationTokens: cacheWrite } : {}),
    };
  }

  private summaryFrom(
    info: PiSessionInfo,
    parsed: PiParsedSession,
    projectId: UrlProjectId,
    summary: PiPageSummary = {
      title: this.deriveTitle(parsed.messageNodes),
      createdAt: parsed.createdAt,
      model: parsed.model,
      usage: piUsageFromPath(parsed.messageNodes),
    },
  ): SessionSummary {
    const updatedAt = new Date(info.mtime).toISOString();
    return {
      id: info.id,
      projectId,
      ownership: { owner: "none" as const },
      createdAt: summary.createdAt ?? updatedAt,
      updatedAt,
      title: summary.title,
      fullTitle: summary.title,
      messageCount: parsed.messageNodes.length,
      provider: "pi",
      model: summary.model ?? "default",
      contextUsage: this.contextUsage(summary),
      lastAgentText: piSummaryExcerpt(parsed.messageNodes),
    };
  }

  async listSessions(projectId: UrlProjectId): Promise<SessionSummary[]> {
    const sessions = await this.scanSessions();
    if (this.closed) return [];
    const out: SessionSummary[] = [];
    for (const info of sessions) {
      const current = await this.refreshSessionInfo(info);
      if (this.closed) return [];
      if (!current) continue;
      const parsed = await this.parseSession(current);
      if (this.closed) return [];
      if (!parsed) continue;
      out.push(this.summaryFrom(current, parsed, projectId));
    }
    return this.closed ? [] : out;
  }

  async getSessionSummary(
    sessionId: string,
    projectId: UrlProjectId,
  ): Promise<SessionSummary | null> {
    const info = await this.findSessionInfo(sessionId);
    if (this.closed || !info) return null;
    const parsed = await this.parseSession(info);
    if (this.closed || !parsed) return null;
    return this.summaryFrom(info, parsed, projectId);
  }

  async getSessionSummaryIfChanged(
    sessionId: string,
    projectId: UrlProjectId,
    cachedMtime: number,
    cachedSize: number,
  ): Promise<{ summary: SessionSummary; mtime: number; size: number } | null> {
    const info = await this.findSessionInfo(sessionId);
    if (this.closed || !info) return null;
    if (info.mtime === cachedMtime && info.size === cachedSize) return null;
    const parsed = await this.parseSession(info);
    if (this.closed || !parsed) return null;
    return {
      summary: this.summaryFrom(info, parsed, projectId),
      mtime: info.mtime,
      size: info.size,
    };
  }

  async getSession(
    sessionId: string,
    projectId: UrlProjectId,
    afterMessageId?: string,
    options?: GetSessionOptions,
  ): Promise<LoadedSession | null> {
    let info = await this.findSessionInfo(sessionId);
    if (this.closed || !info) return null;
    const tailCompactions = options?.tailCompactions ?? options?.boundedCatchUp;
    const before = options?.beforeMessageId;
    const requestedWindow =
      tailCompactions !== undefined ||
      options?.tailTurns !== undefined ||
      before !== undefined;
    const rewound = !!options?.rewindRecords?.length;
    const reason = !requestedWindow
      ? "explicit history"
      : rewound
        ? "rewind projection"
        : info.size <= PI_SMALL_TRANSCRIPT_BYTES
          ? "small transcript"
          : undefined;
    if (reason === undefined) {
      const loaded = await this.readSessionWindow(
        info,
        projectId,
        afterMessageId,
        options,
      );
      if (loaded || this.closed) return loaded;
      info = await this.refreshSessionInfo(info);
      if (!info) return null;
    }

    return this.readCompleteSession(
      info,
      projectId,
      afterMessageId,
      rewound ? undefined : options,
      reason ??
        (before
          ? "unverified older cursor or page"
          : "unverified tail or anchor"),
    );
  }

  private async readSessionWindow(
    info: PiSessionInfo,
    projectId: UrlProjectId,
    after: string | undefined,
    options: GetSessionOptions | undefined,
  ): Promise<LoadedSession | null> {
    const before = after ? undefined : options?.beforeMessageId;
    const key = (id: string) => JSON.stringify([info.filePath, id]);
    const cursor = before ? this.pageStarts.get(key(before)) : undefined;
    if (before && cursor?.version !== info.sourceVersion) return null;
    const window = await readPiTailWindow(
      info.filePath,
      cursor?.offset ?? info.size,
      {
        tailCompactions: after
          ? undefined
          : (options?.tailCompactions ?? options?.boundedCatchUp),
        tailTurns: !before && !after ? options?.tailTurns : undefined,
        afterMessageId: after,
        needLatestSummary: !cursor,
      },
    ).catch(() => undefined);
    if (!window || this.closed) return null;
    const messageNodes = window.path.filter(isPiTranscriptNode);
    const summary =
      cursor?.summary ??
      (await this.readWindowSummary(info, window, messageNodes));
    if (
      !summary ||
      !(await piWindowSourceUnchanged(info.filePath, info.sourceVersion)) ||
      this.closed
    )
      return null;

    const parsed: PiParsedSession = { ...summary, cwd: info.cwd, messageNodes };
    const messages = this.buildMessages(parsed);
    const afterSlice = sliceAfterMessageIdWithMatch(messages, after);
    if (after && !afterSlice.found) return null;
    if (window.start && !after) {
      const startKey = key(window.start.id);
      this.pageStarts.delete(startKey);
      this.pageStarts.set(startKey, {
        offset: window.start.offset,
        version: info.sourceVersion,
        summary,
      });
      if (this.pageStarts.size > 128)
        this.pageStarts.delete(this.pageStarts.keys().next().value!);
    }
    const page = after
      ? afterSlice
      : selectPiWindow(messages, options, window.cut === "bytes");
    const selected = page.messages;
    return {
      summary: this.summaryFrom(info, parsed, projectId, summary),
      transcriptSnapshotUpdatedAt: new Date(info.mtime).toISOString(),
      ...(afterSlice.found ? { afterAnchor: "found" as const } : {}),
      // A hidden prefix cannot supply absolute turn ordinals.
      projectedMessages: window.start
        ? selected
        : stampSelectedPiMessages(messages, selected),
      projectionTotals: piProjectionTotals(messages),
      readWindow: {
        kind: "log-page",
        omittedPrefix:
          !!window.start || (selected.length < messages.length && !after),
        before: !!before,
        cut: window.cut ?? ("cut" in page ? page.cut : undefined),
      },
      data: { provider: "pi", session: { messages: selected } },
    };
  }

  private async readWindowSummary(
    info: PiSessionInfo,
    window: PiTailWindow,
    messageNodes: PiTranscriptNode[],
  ): Promise<PiPageSummary | undefined> {
    if (!window.latest) return;
    const head = await readPiTranscriptHead(info.filePath).catch(
      () => undefined,
    );
    if (
      !head ||
      (this.projectIdentityKey &&
        getProjectIdentityKey(head.cwd) !== this.projectIdentityKey)
    )
      return;
    if (!window.start) {
      return {
        ...window.latest,
        createdAt: head.createdAt,
        title: this.deriveTitle(messageNodes),
      };
    }

    const title =
      head.title === undefined
        ? (
            await readPiTranscriptHead(
              info.filePath,
              undefined,
              PI_DETAIL_HEAD_BYTES,
            ).catch(() => undefined)
          )?.title
        : head.title;
    if (title === undefined) return;
    return {
      ...window.latest,
      createdAt: head.createdAt,
      title: displayTitle(title),
    };
  }

  private async readCompleteSession(
    info: PiSessionInfo,
    projectId: UrlProjectId,
    after: string | undefined,
    options: GetSessionOptions | undefined,
    _reason:
      | "explicit history"
      | "rewind projection"
      | "small transcript"
      | "unverified older cursor or page"
      | "unverified tail or anchor",
  ): Promise<LoadedSession | null> {
    const parsed = await this.parseSession(info);
    if (this.closed || !parsed) return null;

    const messages = this.buildMessages(parsed);
    const before = !after && options?.beforeMessageId;
    const working = before
      ? sliceAtCompactBoundaries(messages, Number.POSITIVE_INFINITY, before)
          .messages
      : messages;
    const afterSlice = sliceAfterMessageIdWithMatch(working, after);
    const page = after ? afterSlice : selectPiWindow(working, options);
    const selected = page.messages;
    const sliced = selected.length !== messages.length || !!before;
    const omittedPrefix = !afterSlice.found && selected.length < working.length;
    const summary = this.summaryFrom(info, parsed, projectId);
    const loaded: LoadedSession = {
      summary,
      transcriptSnapshotUpdatedAt: summary.updatedAt,
      ...(afterSlice.found ? { afterAnchor: "found" as const } : {}),
      data: { provider: "pi", session: { messages: selected } },
    };
    if (!sliced) return loaded;
    loaded.projectedMessages = stampSelectedPiMessages(messages, selected);
    loaded.projectionTotals = piProjectionTotals(messages);
    if (!afterSlice.found) {
      loaded.readWindow = {
        kind: "log-page",
        before: !!before,
        omittedPrefix,
        cut: "cut" in page ? page.cut : undefined,
      };
    }
    return loaded;
  }

  async getAgentMappings(): Promise<{ toolUseId: string; agentId: string }[]> {
    return [];
  }

  async getAgentSession(
    _agentId: string,
  ): Promise<{ messages: Message[]; status: AgentStatus } | null> {
    return null;
  }

  async getSessionFilePath(sessionId: string): Promise<string | null> {
    const info = await this.findSessionInfo(sessionId);
    return this.closed ? null : (info?.filePath ?? null);
  }

  async getNativeSessionRef(
    sessionId: import("@yep-anywhere/shared").NativeSessionId,
  ) {
    const file = await this.findSessionInfo(sessionId);
    if (!file || this.closed) return null;
    const native = await resolveNativeSessionRef(
      "pi",
      this.sessionsDir,
      sessionId,
    ).catch(() => null);
    return this.closed ? null : native;
  }

  async getLastAgentExcerpt(sessionId: string): Promise<string | undefined> {
    const info = await this.findSessionInfo(sessionId);
    if (!info) return undefined;
    const excerpt = await readPiAgentExcerpt(info.filePath).catch(
      () => undefined,
    );
    return this.closed ? undefined : excerpt;
  }

  async readConversationRows(sessionId: string, options: ConversationRowQuery) {
    const info = await this.findSessionInfo(sessionId);
    options.signal.throwIfAborted();
    if (!info || this.closed) throw new Error("Pi transcript unavailable");
    return readConversationRows("pi", [{ path: info.filePath }], options);
  }

  async readIssueTextBatch(
    sessionId: string,
    options: IssueReadOptions,
  ): Promise<IssueTextBatch> {
    options.signal.throwIfAborted();
    const info = await this.findSessionInfo(sessionId);
    options.signal.throwIfAborted();
    if (!info || this.closed) throw new Error("Pi transcript unavailable");
    return readPiIssueTextBatch(info.filePath, options);
  }

  async listSessionFiles(
    _sessionDir: string,
    _options?: { activeAfterMs?: number },
  ): Promise<{ sessionId: string; filePath: string }[]> {
    const sessions = await this.scanSessions();
    return this.closed
      ? []
      : sessions.map((s) => ({ sessionId: s.id, filePath: s.filePath }));
  }

  async getSessionProjectPath(sessionId: string): Promise<string | null> {
    const info = await this.findSessionInfo(sessionId);
    return !this.closed && info ? canonicalizeProjectPath(info.cwd) : null;
  }

  getIndexScopeKey(_sessionDir: string): string {
    return `pi::${this.sessionsDir}::${this.projectIdentityKey ?? "*"}`;
  }

  close(): void {
    this.closed = true;
    this.parseCache.clear();
    this.pageStarts.clear();
  }
}

function displayTitle(title: string | null | undefined): string | null {
  if (!title) return null;
  return title.length > 120 ? `${title.slice(0, 117)}…` : title;
}

function stampSelectedPiMessages(
  messages: Message[],
  selected: Message[],
): Message[] {
  const selection = new Set(selected);
  // Ordinals refer to the full available prefix, including turns outside the page.
  return stampTurnIndexes(messages.map((message) => ({ ...message }))).filter(
    (_message, index) => selection.has(messages[index]!),
  );
}

function piProjectionTotals(
  messages: Message[],
): NonNullable<LoadedSession["projectionTotals"]> {
  return {
    messages: messages.length,
    compactions: messages.filter(
      (message) => message.subtype === "compact_boundary",
    ).length,
    userTurns: messages.filter(isUserTurn).length,
  };
}

function selectPiWindow(
  messages: Message[],
  options: GetSessionOptions | undefined,
  byteCut = false,
): { messages: Message[]; cut?: "turns" } {
  const compactions = options?.tailCompactions ?? options?.boundedCatchUp;
  const turns = !options?.beforeMessageId ? options?.tailTurns : undefined;
  if (turns !== undefined) {
    const selected =
      compactions === undefined
        ? sliceAtUserTurnBoundary(messages, turns)
        : sliceAtCompactAndUserTurnBoundaries(messages, compactions, turns);
    return {
      messages: selected.messages,
      cut:
        selected.pagination.truncatedBy === "user_turn" ? "turns" : undefined,
    };
  }
  return compactions === undefined || byteCut
    ? { messages }
    : { messages: sliceAtCompactBoundaries(messages, compactions).messages };
}
