import type { Stats } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import type { CodexSessionMetaEntry } from "@yep-anywhere/shared";
import {
  SessionDiscoveryIndex,
  type SessionDiscoveryIndexRegistry,
  type SessionDiscoveryRecord,
  type SessionDiscoverySourceFingerprint,
} from "../indexes/SessionDiscoveryIndex.js";
import {
  type CodexRolloutDiscoveryIdentity,
  getCodexRolloutActivityTimeMs,
  getCodexRolloutDiscoveryIdentity,
} from "../utils/codexRolloutFiles.js";
import { isZstdJsonlSupported, readFirstLine } from "../utils/jsonl.js";
import type { CodexSessionFile } from "./codex-shared-scan-cache.js";

export const CODEX_META_READ_MAX_BYTES = 1024 * 1024;

/**
 * Raise when `childDisplayMetadata` reads more of a child's header, so
 * indexed headers are read again once: 3 added the agent path and the start
 * of the child's own history.
 */
const CHILD_METADATA_VERSION = 3;

export interface CodexRolloutDiscoveryMetadata {
  id: string;
  cwd: string;
  timestamp: string;
  isSubagent: boolean;
  /** Verified immediate native parent; session_id can instead name the root. */
  parentThreadId?: string | null;
  childMetadataVersion?: number;
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
  spawnDepth?: number;
  historyStartOrdinal?: number;
}

export interface CodexDiscoveredSession {
  id: string;
  cwd: string;
  filePath: string;
  timestamp: string;
  mtime: number;
  size: number;
  isSubagent: boolean;
  /** Verified immediate native parent; session_id can instead name the root. */
  parentThreadId?: string | null;
  childMetadataVersion?: number;
  agentPath?: string;
  agentNickname?: string;
  agentRole?: string;
  spawnDepth?: number;
  historyStartOrdinal?: number;
}

export interface CodexRolloutDiscoveryStats {
  statCalls: number;
  activeWindowSkips: number;
  discoveryIndexDisabled: number;
  discoveryIndexHits: number;
  discoveryIndexMisses: number;
  discoveryIndexSuspect: number;
  discoveryIndexRefreshes: number;
  representationTransitions: number;
  cacheBackedCompressedReads: number;
  firstLineReadsPlain: number;
  firstLineReadsZstd: number;
  zstdUnsupported: number;
  metadataReadFailures: number;
}

export interface ReadCodexRolloutMetadataOptions {
  sessionsDir: string;
  filePath: string;
  discoveryIndex?: SessionDiscoveryIndex;
  activeAfterMs?: number;
  maxBytes?: number;
  metrics?: CodexRolloutDiscoveryStats;
}

export function createCodexSessionDiscoveryIndex(
  dataDir: string | undefined,
  sessionsDir: string,
  registry?: SessionDiscoveryIndexRegistry,
): SessionDiscoveryIndex | undefined {
  if (!dataDir) return undefined;
  const options = {
    baseDir: join(dataDir, "indexes", "session-discovery"),
    provider: "codex",
    sourceRoot: sessionsDir,
  };
  return registry
    ? registry.getOrCreate(options)
    : new SessionDiscoveryIndex(options);
}

export function createCodexRolloutDiscoveryStats(): CodexRolloutDiscoveryStats {
  return {
    statCalls: 0,
    activeWindowSkips: 0,
    discoveryIndexDisabled: 0,
    discoveryIndexHits: 0,
    discoveryIndexMisses: 0,
    discoveryIndexSuspect: 0,
    discoveryIndexRefreshes: 0,
    representationTransitions: 0,
    cacheBackedCompressedReads: 0,
    firstLineReadsPlain: 0,
    firstLineReadsZstd: 0,
    zstdUnsupported: 0,
    metadataReadFailures: 0,
  };
}

/**
 * Read rollout metadata for a whole enumeration, in file order, fifty at a
 * time as `CodexSessionScanner` does. Awaiting one rollout at a time costs an
 * event-loop turn per file, which on a loaded host turned a one-second walk of
 * 1,568 rollouts into twenty. Each file counts its own stats, summed into
 * `total`, so a window skip is told apart from a failed read.
 */
export async function readCodexRolloutsInBatches<Session>(
  files: readonly string[],
  read: (
    filePath: string,
    stats: CodexRolloutDiscoveryStats,
  ) => Promise<Session | null>,
  total?: CodexRolloutDiscoveryStats,
): Promise<
  Array<{ filePath: string; session: Session | null; skippedByWindow: boolean }>
> {
  const BATCH_SIZE = 50;
  const results = [];
  for (let offset = 0; offset < files.length; offset += BATCH_SIZE) {
    results.push(
      ...(await Promise.all(
        files.slice(offset, offset + BATCH_SIZE).map(async (filePath) => {
          const stats = createCodexRolloutDiscoveryStats();
          const session = await read(filePath, stats);
          if (total)
            for (const key of Object.keys(stats) as Array<keyof typeof stats>)
              total[key] += stats[key];
          return {
            filePath,
            session,
            skippedByWindow: stats.activeWindowSkips > 0,
          };
        }),
      )),
    );
  }
  return results;
}

export async function readCodexRolloutMetadata(
  options: ReadCodexRolloutMetadataOptions,
): Promise<CodexDiscoveredSession | null> {
  const metrics = options.metrics;
  if (metrics) metrics.statCalls += 1;
  const stats = await stat(options.filePath);
  const activityTimeMs = getCodexRolloutActivityTimeMs(options.filePath, stats);
  if (options.activeAfterMs && activityTimeMs < options.activeAfterMs) {
    if (metrics) metrics.activeWindowSkips += 1;
    return null;
  }

  const identity = getCodexRolloutDiscoveryIdentity(
    options.sessionsDir,
    options.filePath,
  );
  if (identity.representation === "zstd" && !isZstdJsonlSupported()) {
    if (metrics) metrics.zstdUnsupported += 1;
    return null;
  }

  const sourceFingerprint = sourceFingerprintFromStats(stats);
  const cached =
    await options.discoveryIndex?.getRecord<CodexRolloutDiscoveryMetadata>(
      identity.shardKey,
      identity.key,
    );
  if (!options.discoveryIndex) {
    if (metrics) metrics.discoveryIndexDisabled += 1;
  } else if (!cached) {
    if (metrics) metrics.discoveryIndexMisses += 1;
  }
  if (
    cached &&
    isCachedRecordUsable(cached, identity, stats, sourceFingerprint)
  ) {
    if (metrics) metrics.discoveryIndexHits += 1;
    if (shouldRefreshCachedRecord(cached, identity, stats, sourceFingerprint)) {
      if (metrics) metrics.discoveryIndexRefreshes += 1;
      if (cached.representation !== identity.representation) {
        if (metrics) metrics.representationTransitions += 1;
      }
      await options.discoveryIndex?.upsertRecord(identity.shardKey, {
        key: identity.key,
        relativePath: identity.relativePath,
        representation: identity.representation,
        metadata: cached.metadata,
        metadataByteLength: cached.metadataByteLength,
        fileSize: stats.size,
        fileMtimeMs: stats.mtimeMs,
        sourceFingerprint,
      });
    }
    if (identity.representation === "zstd") {
      if (metrics) metrics.cacheBackedCompressedReads += 1;
    }
    return toDiscoveredSession(cached.metadata, options.filePath, stats);
  }
  if (cached) {
    if (metrics) metrics.discoveryIndexSuspect += 1;
  }

  if (identity.representation === "zstd") {
    if (metrics) metrics.firstLineReadsZstd += 1;
  } else {
    if (metrics) metrics.firstLineReadsPlain += 1;
  }
  let firstLine: string | null;
  try {
    firstLine = await readFirstLine(
      options.filePath,
      options.maxBytes ?? CODEX_META_READ_MAX_BYTES,
    );
  } catch (error) {
    if (metrics) metrics.metadataReadFailures += 1;
    throw error;
  }
  if (!firstLine) {
    if (metrics) metrics.metadataReadFailures += 1;
    return null;
  }

  const metadata = parseCodexSessionMeta(firstLine, stats);
  if (!metadata) {
    if (metrics) metrics.metadataReadFailures += 1;
    return null;
  }

  await options.discoveryIndex?.upsertRecord(identity.shardKey, {
    key: identity.key,
    relativePath: identity.relativePath,
    representation: identity.representation,
    metadata,
    metadataByteLength: Buffer.byteLength(firstLine, "utf-8") + 1,
    fileSize: stats.size,
    fileMtimeMs: stats.mtimeMs,
    sourceFingerprint,
  });

  return toDiscoveredSession(metadata, options.filePath, stats);
}

/** One rollout head as a root-index locator; null when unreadable or skipped. */
export async function readCodexSessionFile(
  options: ReadCodexRolloutMetadataOptions,
): Promise<CodexSessionFile | null> {
  try {
    const session = await readCodexRolloutMetadata(options);
    if (!session) return null;
    return {
      id: session.id,
      filePath: options.filePath,
      cwd: session.cwd,
      timestamp: session.timestamp,
      mtime: session.mtime,
      size: session.size,
      isSubagent: session.isSubagent,
      parentThreadId: session.parentThreadId ?? null,
      agentPath: session.agentPath,
      agentNickname: session.agentNickname,
      agentRole: session.agentRole,
      spawnDepth: session.spawnDepth,
      historyStartOrdinal: session.historyStartOrdinal,
    };
  } catch {
    return null;
  }
}

function isCachedRecordUsable(
  record: SessionDiscoveryRecord<CodexRolloutDiscoveryMetadata>,
  identity: CodexRolloutDiscoveryIdentity,
  stats: Stats,
  sourceFingerprint: SessionDiscoverySourceFingerprint,
): boolean {
  if (!isCodexRolloutDiscoveryMetadata(record.metadata)) return false;
  const representationChanged =
    record.representation !== identity.representation;
  if (
    !representationChanged &&
    hasSourceFingerprintChanged(record.sourceFingerprint, sourceFingerprint)
  ) {
    return false;
  }

  if (identity.representation === "zstd") {
    if (record.representation === "zstd") {
      return record.fileSize === stats.size;
    }
    return true;
  }

  const minExpectedSize =
    record.representation === identity.representation
      ? Math.max(record.metadataByteLength, record.fileSize)
      : record.metadataByteLength;
  return stats.size >= minExpectedSize;
}

function shouldRefreshCachedRecord(
  record: SessionDiscoveryRecord<CodexRolloutDiscoveryMetadata>,
  identity: CodexRolloutDiscoveryIdentity,
  stats: Stats,
  sourceFingerprint: SessionDiscoverySourceFingerprint,
): boolean {
  if (record.relativePath !== identity.relativePath) return true;
  if (record.representation !== identity.representation) return true;
  if (!record.sourceFingerprint && hasSourceFingerprint(sourceFingerprint)) {
    return true;
  }
  return identity.representation === "zstd" && record.fileSize !== stats.size;
}

function sourceFingerprintFromStats(
  stats: Stats,
): SessionDiscoverySourceFingerprint {
  const fingerprint: SessionDiscoverySourceFingerprint = {};
  if (Number.isFinite(stats.dev)) fingerprint.dev = stats.dev;
  if (Number.isFinite(stats.ino)) fingerprint.ino = stats.ino;
  if (Number.isFinite(stats.birthtimeMs)) {
    fingerprint.birthtimeMs = stats.birthtimeMs;
  }
  return fingerprint;
}

function hasSourceFingerprint(
  fingerprint: SessionDiscoverySourceFingerprint | undefined,
): boolean {
  return (
    fingerprint !== undefined &&
    (fingerprint.dev !== undefined ||
      fingerprint.ino !== undefined ||
      fingerprint.birthtimeMs !== undefined)
  );
}

function hasSourceFingerprintChanged(
  previous: SessionDiscoverySourceFingerprint | undefined,
  current: SessionDiscoverySourceFingerprint,
): boolean {
  if (!previous) return false;
  return (
    fingerprintFieldChanged(previous.dev, current.dev) ||
    fingerprintFieldChanged(previous.ino, current.ino) ||
    fingerprintFieldChanged(previous.birthtimeMs, current.birthtimeMs)
  );
}

function fingerprintFieldChanged(
  previous: number | undefined,
  current: number | undefined,
): boolean {
  return (
    previous !== undefined && current !== undefined && previous !== current
  );
}

function toDiscoveredSession(
  metadata: CodexRolloutDiscoveryMetadata,
  filePath: string,
  stats: Stats,
): CodexDiscoveredSession {
  return {
    id: metadata.id,
    cwd: metadata.cwd,
    filePath,
    timestamp: metadata.timestamp,
    mtime: getCodexRolloutActivityTimeMs(filePath, stats),
    size: stats.size,
    isSubagent: metadata.isSubagent,
    parentThreadId: metadata.parentThreadId ?? null,
    childMetadataVersion: metadata.childMetadataVersion,
    agentPath: metadata.agentPath,
    agentNickname: metadata.agentNickname,
    agentRole: metadata.agentRole,
    spawnDepth: metadata.spawnDepth,
    historyStartOrdinal: metadata.historyStartOrdinal,
  };
}

function parseCodexSessionMeta(
  firstLine: string,
  stats: Stats,
): CodexRolloutDiscoveryMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(firstLine) as unknown;
  } catch {
    return null;
  }

  if (!isObjectRecord(parsed)) return null;
  if (parsed.type !== "session_meta") return null;
  if (!isObjectRecord(parsed.payload)) return null;

  const meta = parsed.payload as Partial<CodexSessionMetaEntry["payload"]>;
  if (typeof meta.id !== "string" || typeof meta.cwd !== "string") {
    return null;
  }

  return {
    id: meta.id,
    cwd: meta.cwd,
    timestamp:
      typeof meta.timestamp === "string"
        ? meta.timestamp
        : new Date(stats.mtimeMs).toISOString(),
    isSubagent: isSubagentSessionMeta(meta),
    parentThreadId: nativeParentThreadId(meta),
    childMetadataVersion: CHILD_METADATA_VERSION,
    ...childDisplayMetadata(meta),
  };
}

function childDisplayMetadata(meta: Partial<CodexSessionMetaEntry["payload"]>) {
  const spawn =
    typeof meta.source === "object"
      ? meta.source?.subagent?.thread_spawn
      : undefined;
  const path = meta.agent_path ?? spawn?.agent_path;
  const nickname = meta.agent_nickname ?? spawn?.agent_nickname;
  const role =
    meta.agent_role ??
    ("agent_type" in meta ? meta.agent_type : undefined) ??
    spawn?.agent_role ??
    spawn?.agent_type;
  const depth = spawn?.depth;
  const historyStart = meta.subagent_history_start_ordinal;
  return {
    ...(typeof path === "string" ? { agentPath: path.slice(0, 1024) } : {}),
    ...(typeof nickname === "string"
      ? { agentNickname: nickname.slice(0, 256) }
      : {}),
    ...(typeof role === "string" ? { agentRole: role.slice(0, 256) } : {}),
    ...(typeof depth === "number" && Number.isSafeInteger(depth) && depth >= 0
      ? { spawnDepth: depth }
      : {}),
    ...(typeof historyStart === "number" &&
    Number.isSafeInteger(historyStart) &&
    historyStart >= 0
      ? { historyStartOrdinal: historyStart }
      : {}),
  };
}

function nativeParentThreadId(
  meta: Partial<CodexSessionMetaEntry["payload"]>,
): string | null {
  // The qualified navigation path is native thread spawning. Review/compact
  // and internal delegate histories need their own persistence qualification;
  // they were not exposed by the previous launch-correlated materializer.
  const sourceValue: unknown = meta.source;
  if (
    isObjectRecord(sourceValue) &&
    (sourceValue.internal !== undefined ||
      (sourceValue.subagent !== undefined &&
        (!isObjectRecord(sourceValue.subagent) ||
          !isObjectRecord(sourceValue.subagent.thread_spawn))))
  )
    return null;
  if (
    typeof sourceValue === "string" &&
    /^subagent[_-]/i.test(sourceValue) &&
    !/thread[_-]?spawn/i.test(sourceValue)
  )
    return null;
  const direct = hasNonEmptyString(meta.parent_thread_id)
    ? meta.parent_thread_id
    : null;
  const source =
    typeof meta.source === "object"
      ? meta.source?.subagent?.thread_spawn?.parent_thread_id
      : undefined;
  const nested = hasNonEmptyString(source) ? source : null;
  // Conflicting native claims remain unresolved; never use the root session_id.
  return direct && nested && direct !== nested ? null : (direct ?? nested);
}

export function isSubagentSessionMeta(
  meta: Partial<CodexSessionMetaEntry["payload"]>,
): boolean {
  if (hasNonEmptyString(meta.parent_thread_id)) {
    return true;
  }

  if (isStructuredThreadSpawnSource(meta.source)) {
    return true;
  }

  if (isSubagentSourceString(meta.thread_source)) {
    return true;
  }

  return false;
}

function isStructuredThreadSpawnSource(source: unknown): boolean {
  if (!isObjectRecord(source)) {
    return false;
  }

  const subagent = source.subagent;
  if (!isObjectRecord(subagent)) {
    return false;
  }

  const threadSpawn = subagent.thread_spawn;
  if (!isObjectRecord(threadSpawn)) {
    return false;
  }

  return hasNonEmptyString(threadSpawn.parent_thread_id);
}

function isSubagentSourceString(value: unknown): boolean {
  return (
    typeof value === "string" &&
    /(?:subagent|thread[_-]?spawn)/i.test(value.trim())
  );
}

function hasNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isCodexRolloutDiscoveryMetadata(
  value: unknown,
): value is CodexRolloutDiscoveryMetadata {
  if (!isObjectRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.cwd === "string" &&
    typeof value.timestamp === "string" &&
    typeof value.isSubagent === "boolean" &&
    // Older cached child headers lack this proof; refresh those headers once.
    (!value.isSubagent ||
      (value.childMetadataVersion === CHILD_METADATA_VERSION &&
        (value.parentThreadId === null ||
          typeof value.parentThreadId === "string")))
  );
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
