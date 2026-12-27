import { type Stats, realpathSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { antigravitySummariesPath } from "../sdk/providers/antigravity-runtime.js";
import {
  type AntigravityActiveChildrenOptions,
  getProviderSqliteWorker,
  type ProviderSqliteWorkerHost,
} from "../storage/provider-sqlite-worker-host.js";
import type { ProviderSessionWatcherSpec } from "../watcher/ProviderSessionWatcherRegistry.js";
import { WarningThrottle } from "../logging/warning-throttle.js";
import { catalogFileVersion } from "./catalog-adapters/row.js";

/** `agy` writes `0001-01-01 00:00:00+00:00` while a subagent is still running. */
const MIN_VALID_SUMMARY_TIMESTAMP_MS = Date.UTC(2000, 0, 1);
export const ANTIGRAVITY_SESSION_ID =
  /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const ANTIGRAVITY_RELATIONSHIP_MAX_SEEDS = 256;

export interface AntigravitySummaryRow {
  conversationId: string;
  cwd?: string;
  title?: string;
  agentName?: string;
  parentConversationId?: string;
  /** True whenever the native parent column is non-empty, independent of length/format validation. */
  isChild: boolean;
  nestingDepth?: number;
  status?: string;
  notFullyIdle?: boolean;
  killed?: boolean;
  lastModifiedMs?: number;
  /** When the user last prompted the conversation, by `agy`'s record. */
  lastUserInputMs?: number;
  /** Steps `agy` counts for the conversation: 0 when it was never prompted. */
  stepCount?: number;
}

export interface AntigravitySummaryRawRow {
  conversation_id: unknown;
  workspace_uris: unknown;
  title: unknown;
  agent_name: unknown;
  parent_conversation_id: unknown;
  is_child: unknown;
  nesting_depth: unknown;
  status: unknown;
  not_fully_idle: unknown;
  killed: unknown;
  last_modified_time: unknown;
  last_user_input_time?: unknown;
  step_count?: unknown;
}

export interface AntigravityRelationshipSnapshot {
  hasParentIds: boolean;
  rows: AntigravitySummaryRawRow[];
  /** True when seed, depth, or row bounds prevented a complete lineage read. */
  truncated: boolean;
  /** The first bound that did, and its value. */
  truncatedBy?: { bound: AntigravitySummaryBound; limit: number };
}

type AntigravitySummaryBound = "seeds" | "depth" | "rows" | "scan_rows";

export interface AntigravityChildStatus {
  conversationId: string;
  parentConversationId?: string;
  status?: string;
  notFullyIdle: boolean;
  killed: boolean;
  lastModifiedMs?: number;
}

interface AntigravityActiveDirectChild {
  conversationId: string;
  title?: string;
  agentName?: string;
  status?: string;
  notFullyIdle: boolean;
}

export interface AntigravityActiveChildrenResult {
  children: AntigravityActiveDirectChild[];
  /** True when an unindexed scan reached `maxScanRows` with additional rows remaining. */
  truncated: boolean;
  /** Rowid cursor to continue an incomplete unindexed scan on the next probe. */
  nextCursorRowId?: number;
  /** Opaque DB+WAL+SHM+data_version token for avoiding redundant rescans once a full pass finishes. */
  versionKey: string;
  /** True when `knownCompletedVersion` already matched `versionKey` so no SQLite scan ran. */
  skippedUnchanged?: boolean;
}

/**
 * Shared predicate deciding whether a native Antigravity child conversation is
 * still actively running. Used by both background retention and child replay
 * authorization so neither can diverge on `IDLE` + `not_fully_idle = 1`.
 */
export function isAntigravityChildRunning(row: {
  status?: string;
  notFullyIdle?: boolean;
  killed?: boolean;
}): boolean {
  if (row.killed) return false;
  return (
    row.status === "CASCADE_RUN_STATUS_RUNNING" || row.notFullyIdle === true
  );
}

/**
 * Watch the physical Antigravity `conversations/` directory (non-recursively)
 * plus a bounded non-recursive companion watch on the sibling
 * `conversation_summaries.db` and `-wal` files, so lineage-only commits
 * invalidate both the retained catalog and provider-child relationships
 * without recursively watching sibling directories like `brain/`.
 */
function antigravityWatchOptions(sessionsDir: string) {
  let physicalDir = sessionsDir;
  try {
    physicalDir = realpathSync(sessionsDir);
  } catch {
    // Keep configured path when the store has not been created yet.
  }
  const summariesName = basename(antigravitySummariesPath(physicalDir));
  const walName = `${summariesName}-wal`;
  return {
    provider: "antigravity" as const,
    watchDir: physicalDir,
    recursive: false,
    companionWatchDir: {
      dir: dirname(physicalDir),
      files: [summariesName, walName],
    },
    debounceMs: 200,
  };
}

export function antigravitySessionWatcherSpec(
  sessionsDir: string,
  routedDataDir?: string,
): ProviderSessionWatcherSpec {
  const primary = antigravityWatchOptions(sessionsDir);
  const routedDir = routedDataDir
    ? join(
        routedDataDir,
        "agent-auth-router",
        "antigravity-home",
        "antigravity-cli",
        "conversations",
      )
    : undefined;
  const routed = routedDir ? antigravityWatchOptions(routedDir) : undefined;
  return {
    family: "antigravity",
    ...primary,
    ...(routed && routed.watchDir !== primary.watchDir
      ? { additionalWatchers: [routed] }
      : {}),
  };
}

/** Parse `agy` SQLite timestamps like `2026-11-21 17:10:18.409203+00:00`. */
export function parseAntigravitySummaryTime(
  value: unknown,
): number | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.includes("T")
    ? trimmed
    : trimmed.replace(" ", "T");
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed) || parsed < MIN_VALID_SUMMARY_TIMESTAMP_MS)
    return undefined;
  return parsed;
}

/**
 * `agy` lists the cwd its client named in `session/new` first, then, when it
 * differs, its own process directory as Go's `os.Getwd` reports it, which
 * honours an inherited `PWD`
 * (`["file:///real/x", "file:///link/x"]` for a server launched through the
 * link). YA binds the first: the cwd it supplied.
 */
export function parseAntigravityWorkspaceUri(
  workspaceUris: unknown,
): string | undefined {
  if (typeof workspaceUris !== "string" || !workspaceUris) return undefined;
  try {
    const uris = JSON.parse(workspaceUris) as unknown;
    if (!Array.isArray(uris)) return undefined;
    const supplied = uris.find(
      (uri): uri is string =>
        typeof uri === "string" && uri.startsWith("file://"),
    );
    return supplied ? fileURLToPath(supplied) : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeAntigravitySummaryRow(
  row: AntigravitySummaryRawRow,
): AntigravitySummaryRow | undefined {
  if (typeof row.conversation_id !== "string" || !row.conversation_id)
    return undefined;
  const cwd = parseAntigravityWorkspaceUri(row.workspace_uris);
  const title =
    typeof row.title === "string" && row.title.length > 0
      ? row.title
      : undefined;
  const agentName =
    typeof row.agent_name === "string" && row.agent_name.length > 0
      ? row.agent_name
      : undefined;
  const parentConversationId =
    typeof row.parent_conversation_id === "string" &&
    row.parent_conversation_id.length > 0
      ? row.parent_conversation_id
      : undefined;
  const isChild =
    row.is_child === 1 ||
    row.is_child === true ||
    parentConversationId !== undefined;
  const nestingDepth =
    typeof row.nesting_depth === "number" &&
    Number.isSafeInteger(row.nesting_depth) &&
    row.nesting_depth >= 0
      ? row.nesting_depth
      : undefined;
  const status =
    typeof row.status === "string" && row.status.length > 0
      ? row.status
      : undefined;
  const notFullyIdle =
    row.not_fully_idle === 1 || row.not_fully_idle === true
      ? true
      : row.not_fully_idle === 0 || row.not_fully_idle === false
        ? false
        : undefined;
  const killed = row.killed === 1 || row.killed === true;
  const lastModifiedMs = parseAntigravitySummaryTime(row.last_modified_time);
  const lastUserInputMs = parseAntigravitySummaryTime(row.last_user_input_time);
  const stepCount =
    typeof row.step_count === "number" &&
    Number.isSafeInteger(row.step_count) &&
    row.step_count >= 0
      ? row.step_count
      : undefined;
  return {
    conversationId: row.conversation_id,
    ...(cwd ? { cwd } : {}),
    ...(title ? { title } : {}),
    ...(agentName ? { agentName } : {}),
    ...(parentConversationId ? { parentConversationId } : {}),
    isChild,
    ...(nestingDepth !== undefined ? { nestingDepth } : {}),
    ...(status ? { status } : {}),
    ...(notFullyIdle !== undefined ? { notFullyIdle } : {}),
    killed,
    ...(lastModifiedMs !== undefined ? { lastModifiedMs } : {}),
    ...(lastUserInputMs !== undefined ? { lastUserInputMs } : {}),
    ...(stepCount !== undefined ? { stepCount } : {}),
  };
}

const truncationWarnings = new WarningThrottle();

/** A bounded summary read left rows out, so what it feeds is incomplete. */
function warnTruncated(
  op: "catalog" | "relationships",
  rowsRead: number,
  by: { bound: AntigravitySummaryBound; limit: number },
): void {
  truncationWarnings.warn(
    op,
    {
      event: "antigravity_summaries_truncated",
      op,
      rowsRead,
      ...by,
    },
    "ANTIGRAVITY_SUMMARIES: bounded read left rows out",
  );
}

async function assertInStoreAsync(
  storeDir: string,
  filePath: string,
  required: boolean,
): Promise<Stats | undefined> {
  let physical: string;
  try {
    physical = await realpath(filePath);
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException).code === "ENOENT")
      return undefined;
    throw error;
  }
  const expectedName = basename(filePath);
  if (dirname(physical) !== storeDir || basename(physical) !== expectedName)
    throw new Error("Antigravity summaries database escapes its native store");
  const info = await stat(physical);
  if (!info.isFile())
    throw new Error("Invalid Antigravity summaries database file");
  return info;
}

export interface AntigravitySummariesVersion {
  key: string;
  withoutWalCtime: string;
}

function walVersionWithoutCtime(info: Stats | undefined): string {
  return info ? `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}` : "";
}

/**
 * Validates that `conversation_summaries.db` and any existing `-wal`/`-shm`
 * sidecars stay physically inside their parent store directory and returns a
 * DB+WAL cache key and the components that must survive a read unchanged.
 */
export async function antigravitySummariesVersion(
  databasePath: string,
): Promise<AntigravitySummariesVersion | undefined> {
  let storeDir: string;
  try {
    storeDir = await realpath(dirname(databasePath));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const dbInfo = await assertInStoreAsync(storeDir, databasePath, false);
  if (!dbInfo) return undefined;
  const walInfo = await assertInStoreAsync(
    storeDir,
    `${databasePath}-wal`,
    false,
  );
  // SQLite can rebuild this WAL index while opening a closed database.
  // Its location still needs validation. The DB and WAL track writes.
  await assertInStoreAsync(storeDir, `${databasePath}-shm`, false);
  const db = catalogFileVersion(dbInfo);
  return {
    key: `${db}|${walInfo ? catalogFileVersion(walInfo) : ""}`,
    withoutWalCtime: `${db}|${walVersionWithoutCtime(walInfo)}`,
  };
}

export class AntigravitySummariesReader {
  private closed = false;
  private workerHandleKept = false;
  private readonly workerHost: ProviderSqliteWorkerHost;
  private activeChildrenCache?: {
    key: string;
    result: AntigravityActiveChildrenResult;
  };

  constructor(
    private readonly databasePath: string,
    options: { workerHost?: ProviderSqliteWorkerHost } = {},
  ) {
    this.workerHost = options.workerHost ?? getProviderSqliteWorker();
  }

  async readRow(
    conversationId: string,
  ): Promise<AntigravitySummaryRow | undefined> {
    try {
      return await this.readRowStrictAsync(conversationId, { keepOpen: true });
    } catch {
      return undefined;
    }
  }

  /** Unknown until the database can be opened, false for an older schema. */
  async supportsRootSettlement(): Promise<boolean | undefined> {
    if (this.closed) return undefined;
    this.workerHandleKept = true;
    return this.workerHost
      .run<boolean>({
        op: "antigravity.supportsRootSettlement",
        databasePath: this.databasePath,
      })
      .catch(() => undefined);
  }

  /** Missing rows in a readable database release confirmed children. A failed read must preserve them. */
  async readChildStatuses(
    childIds: readonly string[],
  ): Promise<Map<string, AntigravityChildStatus> | undefined> {
    const out = new Map<string, AntigravityChildStatus>();
    if (!childIds.length) return out;
    if (this.closed) return undefined;
    this.workerHandleKept = true;
    try {
      const rows = await this.workerHost.run<
        | Pick<
            AntigravitySummaryRawRow,
            | "conversation_id"
            | "parent_conversation_id"
            | "status"
            | "not_fully_idle"
            | "killed"
            | "last_modified_time"
          >[]
        | undefined
      >({
        op: "antigravity.readChildStatuses",
        databasePath: this.databasePath,
        childIds,
      });
      if (!rows) return undefined;
      for (const row of rows) {
        if (typeof row.conversation_id !== "string") continue;
        const parentId =
          typeof row.parent_conversation_id === "string" &&
          row.parent_conversation_id.trim()
            ? row.parent_conversation_id.trim()
            : undefined;
        const lastModifiedMs = parseAntigravitySummaryTime(
          row.last_modified_time,
        );
        out.set(row.conversation_id, {
          conversationId: row.conversation_id,
          ...(parentId ? { parentConversationId: parentId } : {}),
          ...(typeof row.status === "string" && row.status
            ? { status: row.status }
            : {}),
          notFullyIdle: row.not_fully_idle === 1 || row.not_fully_idle === true,
          killed: row.killed === 1 || row.killed === true,
          ...(lastModifiedMs !== undefined ? { lastModifiedMs } : {}),
        });
      }
      return out;
    } catch {
      return undefined;
    }
  }

  async readActiveDirectChildren(
    parentId: string,
    options: AntigravityActiveChildrenOptions = {},
  ): Promise<AntigravityActiveChildrenResult | undefined> {
    if (this.closed) return undefined;
    this.workerHandleKept = true;
    const key = JSON.stringify([
      parentId,
      options.limit,
      options.maxScanRows,
      options.afterRowId,
    ]);
    const cached =
      this.activeChildrenCache?.key === key
        ? this.activeChildrenCache.result
        : undefined;
    const reply = await this.workerHost
      .run<
        | {
            versionKey: string;
            rows?: Pick<
              AntigravitySummaryRawRow,
              | "conversation_id"
              | "title"
              | "agent_name"
              | "status"
              | "not_fully_idle"
              | "killed"
            >[];
            skippedUnchanged?: boolean;
            nextCursorRowId?: number;
          }
        | undefined
      >({
        op: "antigravity.readActiveDirectChildren",
        databasePath: this.databasePath,
        parentId,
        options: {
          ...options,
          knownCompletedVersion:
            options.knownCompletedVersion ?? cached?.versionKey,
        },
      })
      .catch(() => undefined);
    if (this.closed || !reply) return undefined;
    const { versionKey, nextCursorRowId } = reply;
    if (reply.skippedUnchanged) {
      if (options.knownCompletedVersion === undefined) return cached;
      return {
        versionKey,
        children: [],
        truncated: false,
        skippedUnchanged: true,
      };
    }
    const out: AntigravityActiveDirectChild[] = [];
    for (const row of reply.rows ?? []) {
      if (typeof row.conversation_id !== "string" || !row.conversation_id) {
        continue;
      }
      const killed = row.killed === 1 || row.killed === true;
      const notFullyIdle =
        row.not_fully_idle === 1 || row.not_fully_idle === true;
      const status =
        typeof row.status === "string" && row.status ? row.status : undefined;
      if (!isAntigravityChildRunning({ status, notFullyIdle, killed })) {
        continue;
      }
      out.push({
        conversationId: row.conversation_id,
        ...(typeof row.title === "string" && row.title.trim()
          ? { title: row.title.trim() }
          : {}),
        ...(typeof row.agent_name === "string" && row.agent_name.trim()
          ? { agentName: row.agent_name.trim() }
          : {}),
        ...(status ? { status } : {}),
        notFullyIdle,
      });
    }

    const result = {
      children: out,
      truncated: nextCursorRowId !== undefined,
      ...(nextCursorRowId !== undefined ? { nextCursorRowId } : {}),
      versionKey,
    };
    this.activeChildrenCache = { key, result };
    return result;
  }

  /**
   * Off-thread strict point read via the provider SQLite worker so NFS locks
   * and stat/realpath calls never block the request event loop.
   */
  async readRowStrictAsync(
    conversationId: string,
    options: { keepOpen?: boolean } = {},
  ): Promise<AntigravitySummaryRow | undefined> {
    if (this.closed) {
      throw new Error("Antigravity summaries database unavailable");
    }
    this.workerHandleKept ||= options.keepOpen === true;
    const raw = await this.workerHost.run<AntigravitySummaryRawRow | undefined>(
      {
        op: "antigravity.readRow",
        databasePath: this.databasePath,
        conversationId,
        keepOpen: options.keepOpen,
      },
    );
    return raw ? normalizeAntigravitySummaryRow(raw) : undefined;
  }

  /**
   * Off-thread bounded full-table read for catalog scans via the provider
   * SQLite worker.
   */
  async readAllRowsAsync(
    limit: number,
    options: { keepOpen?: boolean } = {},
  ): Promise<{
    rows: Map<string, AntigravitySummaryRow>;
    complete: boolean;
  }> {
    if (this.closed) {
      throw new Error("Antigravity summaries database unavailable");
    }
    this.workerHandleKept ||= options.keepOpen === true;
    const { rawRows, complete } = await this.workerHost.run<{
      rawRows: AntigravitySummaryRawRow[];
      complete: boolean;
    }>({
      op: "antigravity.readAllRows",
      databasePath: this.databasePath,
      limit,
      keepOpen: options.keepOpen,
    });
    const rows = new Map<string, AntigravitySummaryRow>();
    for (const raw of rawRows) {
      const normalized = normalizeAntigravitySummaryRow(raw);
      if (normalized) rows.set(normalized.conversationId, normalized);
    }
    if (!complete)
      warnTruncated("catalog", rawRows.length, { bound: "rows", limit });
    return { rows, complete };
  }

  /**
   * Off-thread single-transaction lineage snapshot via the provider SQLite
   * worker. Optional `expectedScopeDir` runs the directory `realpath` check
   * synchronously beside the SQLite read inside the worker, returning `null`
   * on scope mismatch.
   */
  async readRelationshipSnapshotAsync(
    parentIds: readonly string[],
    relatedIds: readonly string[] = [],
    limits: {
      maxSeeds?: number;
      maxDepth?: number;
      maxRows?: number;
      maxScanRows?: number;
    } = {},
    options: {
      expectedScopeDir?: { directory: string; scope: string };
      keepOpen?: boolean;
    } = {},
  ): Promise<AntigravityRelationshipSnapshot | null> {
    if (this.closed) {
      throw new Error("Antigravity native relationship store unavailable");
    }
    // The worker keeps this op's handle unless told otherwise.
    this.workerHandleKept ||= options.keepOpen !== false;
    const snapshot =
      await this.workerHost.run<AntigravityRelationshipSnapshot | null>({
        op: "antigravity.readRelationshipSnapshot",
        databasePath: this.databasePath,
        parentIds,
        relatedIds,
        limits,
        expectedScopeDir: options.expectedScopeDir,
        keepOpen: options.keepOpen,
      });
    if (snapshot?.truncatedBy)
      warnTruncated(
        "relationships",
        snapshot.rows.length,
        snapshot.truncatedBy,
      );
    return snapshot;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.activeChildrenCache = undefined;
    // The worker's handle is shared per database path: a reader that never
    // kept one must not evict the handle and snapshots other readers use.
    if (this.workerHandleKept)
      await this.workerHost.closePath(this.databasePath);
  }
}
