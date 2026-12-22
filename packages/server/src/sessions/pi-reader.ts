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

import { resolveNativeSessionRef } from "./SessionIdentityStore.js";
import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { getModelContextWindow, type UrlProjectId } from "@yep-anywhere/shared";
import {
  type PiContentBlock,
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
  piToolResultUuid,
  piTruncationNotice,
  piUserImageBlock,
} from "../sdk/providers/pi-event-mapping.js";
import {
  PI_EFFORT_RETRY_ENTRY_TYPE,
  piEffortRetryNoticeText,
  readPiEffortRetryRecord,
} from "../sdk/providers/pi-effort-retry.js";
import {
  attachPiResultDetailToToolInput,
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
import { extractLastAgentExcerpt } from "./agent-excerpt.js";
import { getForkedSessionFile } from "./fork-discovery.js";
import { readFirstLine } from "../utils/jsonl.js";

export interface PiSessionReaderOptions {
  /** Override for testing (defaults to ~/.pi/agent/sessions) */
  sessionsDir?: string;
  /** Filter to sessions belonging to this exact cwd */
  projectPath?: string;
  getContextWindow?: (model: string | undefined) => number | undefined;
}

type PiTranscriptNode = Extract<
  PiSessionEntry,
  { type: "message" | "custom" | "compaction" }
>;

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

function piSourceVersion(stats: {
  dev: number;
  ino: number;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
}) {
  return `${stats.dev}:${stats.ino}:${stats.mtimeMs}:${stats.ctimeMs}:${stats.size}`;
}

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
      try {
        // Unknown entry types can link the active leaf to known messages.
        const node = JSON.parse(line) as PiSessionEntry | null;
        if (typeof node?.id === "string") nodes.push(node);
      } catch {
        // skip malformed line
      }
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

    const messageNodes = path.filter(
      (n): n is PiTranscriptNode =>
        n.type === "message" ||
        n.type === "compaction" ||
        (n.type === "custom" && n.customType === PI_EFFORT_RETRY_ENTRY_TYPE),
    );
    const model = this.modelFromPath(path);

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

  private modelFromPath(path: PiSessionEntry[]): string | null {
    // Prefer the last model_change on the active path; fall back to the last
    // assistant message's own provider/model.
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const n = path[i];
      if (n?.type === "model_change" && n.modelId) {
        return n.provider ? `${n.provider}/${n.modelId}` : n.modelId;
      }
    }
    for (let i = path.length - 1; i >= 0; i -= 1) {
      const node = path[i];
      const m = node?.type === "message" ? node.message : undefined;
      if (m?.role === "assistant" && m.model) {
        return m.provider ? `${m.provider}/${m.model}` : m.model;
      }
    }
    return null;
  }

  private contentText(content: unknown): string {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((b) => {
          const block = b as PiContentBlock;
          return block?.type === "text" && typeof block.text === "string"
            ? block.text
            : "";
        })
        .filter(Boolean)
        .join("\n");
    }
    return "";
  }

  private userContent(
    content: Extract<PiMessage, { role: "user" }>["content"],
  ): string | ContentBlock[] {
    if (!Array.isArray(content)) return this.contentText(content);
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
    return hasImage ? blocks : this.contentText(content);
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

    if (m.role === "user") {
      return {
        type: "user",
        uuid,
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
      const notice = piTruncationNotice(m.stopReason);
      if (notice) blocks.push(notice);
      // Effort retries leave the refused attempt off the active path and
      // persist their own notice. An active failure needs visible text itself.
      if (
        m.stopReason === "error" &&
        typeof m.errorMessage === "string" &&
        m.errorMessage.trim() &&
        !firstTool?.id &&
        !blocks.some((block) => block.type === "text" && block.text?.trim())
      ) {
        blocks.push({ type: "text", text: m.errorMessage });
      }
      const message: Message = {
        type: "assistant",
        uuid:
          typeof m.yaMessageId === "string" && m.yaMessageId
            ? m.yaMessageId
            : uuid,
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
      return {
        type: "user",
        uuid: toolCallId ? piToolResultUuid(toolCallId) : uuid,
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
      messages.push(mapped);
      if (node.type === "message" && node.message?.role === "user") {
        messages.push(...refusals);
        refusals = [];
      }
    });
    messages.push(...refusals);
    return messages;
  }

  private deriveTitle(parsed: PiParsedSession): string | null {
    const firstUser = parsed.messageNodes.find(
      (n) => n.type === "message" && n.message?.role === "user",
    );
    if (firstUser?.type !== "message") return null;
    const text = this.contentText(firstUser.message?.content).trim();
    if (!text) return null;
    const firstLine = (text.split("\n")[0] ?? "").trim();
    return firstLine.length > 120 ? `${firstLine.slice(0, 117)}…` : firstLine;
  }

  private contextUsage(parsed: PiParsedSession): ContextUsage | undefined {
    for (let i = parsed.messageNodes.length - 1; i >= 0; i -= 1) {
      const node = parsed.messageNodes[i];
      if (node?.type === "compaction") return undefined;
      const message = node?.type === "message" ? node.message : undefined;
      if (
        message?.role !== "assistant" ||
        !message.usage ||
        message.stopReason === "error" ||
        message.stopReason === "aborted"
      )
        continue;

      const {
        input = 0,
        output = 0,
        cacheRead = 0,
        cacheWrite = 0,
        totalTokens,
      } = message.usage;
      // Pi seeds its live context estimate from the last usable request's total.
      const inputTokens =
        totalTokens || input + output + cacheRead + cacheWrite;
      if (!Number.isFinite(inputTokens) || inputTokens <= 0) continue;

      const model = message.model
        ? message.provider
          ? `${message.provider}/${message.model}`
          : message.model
        : (parsed.model ?? undefined);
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
    return undefined;
  }

  private summaryFrom(
    info: PiSessionInfo,
    parsed: PiParsedSession,
    projectId: UrlProjectId,
  ): SessionSummary {
    const title = this.deriveTitle(parsed);
    const updatedAt = new Date(info.mtime).toISOString();
    const lastAgentText = extractLastAgentExcerpt(this.buildMessages(parsed));
    return {
      id: info.id,
      projectId,
      ownership: { owner: "none" as const },
      createdAt: parsed.createdAt ?? updatedAt,
      updatedAt,
      title,
      fullTitle: title,
      messageCount: parsed.messageNodes.length,
      provider: "pi",
      model: parsed.model ?? "default",
      contextUsage: this.contextUsage(parsed),
      lastAgentText,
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
    _options?: GetSessionOptions,
  ): Promise<LoadedSession | null> {
    const info = await this.findSessionInfo(sessionId);
    if (this.closed || !info) return null;
    const parsed = await this.parseSession(info);
    if (this.closed || !parsed) return null;

    const messages = this.buildMessages(parsed);
    const filtered = afterMessageId
      ? this.messagesAfter(messages, afterMessageId)
      : messages;

    return {
      summary: this.summaryFrom(info, parsed, projectId),
      transcriptSnapshotUpdatedAt: new Date(info.mtime).toISOString(),
      data: {
        provider: "pi",
        session: { messages: filtered },
      },
    };
  }

  private messagesAfter(
    messages: Message[],
    afterMessageId: string,
  ): Message[] {
    const idx = messages.findIndex(
      (message) =>
        message.uuid === afterMessageId || message.id === afterMessageId,
    );
    return idx === -1 ? messages : messages.slice(idx + 1);
  }

  async getAgentMappings(): Promise<{ toolUseId: string; agentId: string }[]> {
    return [];
  }

  async getAgentSession(
    _agentId: string,
  ): Promise<{ messages: Message[]; status: string } | null> {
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
    const parsed = await this.parseSession(info);
    return !this.closed && parsed
      ? extractLastAgentExcerpt(this.buildMessages(parsed))
      : undefined;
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
  }
}
