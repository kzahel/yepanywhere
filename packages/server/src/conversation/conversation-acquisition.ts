import { createHash, type Hash } from "node:crypto";
import { normalizeCodexToolOutputWithContext } from "../codex/normalization.js";
import { open, stat } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import {
  parseCodexSessionEntry,
  type ClaudeSessionEntry,
  type CodexSessionEntry,
} from "@yep-anywhere/shared";
import {
  resolveCodexRolloutLineage,
  type ResolveCodexRolloutPath,
} from "../sessions/codex-rollout-lineage.js";
import { tagCodexEntrySourceByteOffset } from "../sessions/codex-message-identity.js";
import { normalizeConversationEntries } from "../sessions/normalization.js";
import {
  MAX_PROJECTION_INPUT_BYTES,
  MAX_PROJECTION_RECORDS,
  type ConversationInput,
} from "./conversation-projection.js";

export const MAX_CONVERSATION_RECORD_BYTES = 1024 * 1024;
const MAX_SCAN_BYTES = 256 * 1024 * 1024;
const MAX_NATIVE_RECORDS = 100_000;
const MAX_DETAIL_TEXT = 4096;
type Native = ClaudeSessionEntry | CodexSessionEntry;
export interface ConversationReadOptions {
  path: string;
  provider: "claude" | "codex";
  sessionId: string;
  signal: AbortSignal;
  resolveRolloutPath?: ResolveCodexRolloutPath;
  metrics?: {
    /** JSONL body scan bytes. Header discovery is owned by the lineage resolver. */
    bytesRead: number;
    parsedRecords: number;
    retainedBytes: number;
    cacheHit: boolean;
    validationBytesRead?: number;
  };
}
interface Cached {
  digest: string;
  stats: Stats;
  offset: number;
  probe: Buffer;
  entries: Native[];
  bytes: number;
  records: number;
}
/** One file, or the frozen prefix of an ancestor file, in lineage order. */
interface Segment {
  path: string;
  end?: number;
  startOrdinal?: number;
  endOrdinal?: number;
}
/** Budgets that every segment of one read draws on together. */
interface LineageTotals {
  scanBytes: number;
  records: number;
  retainedBytes: number;
}

/** Bound incidental provider detail before retaining it. Prose remains exact.
 * Successful tool bodies/thinking are not part of the compact wire view;
 * preserve tool identity, structured failure facts and bounded head/tail text.
 */
function boundedDetails(value: unknown): unknown {
  if (typeof value === "string")
    return value.length <= MAX_DETAIL_TEXT
      ? value
      : `${value.slice(0, MAX_DETAIL_TEXT / 2)}\n[detail omitted]\n${value.slice(-MAX_DETAIL_TEXT / 2)}`;
  if (Array.isArray(value)) return value.map(boundedDetails);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, boundedDetails(item)]),
    );
  return value;
}
function retain(
  entry: Record<string, unknown>,
  provider: "claude" | "codex",
): Native | undefined {
  if (provider === "codex") {
    if (
      !["session_meta", "compacted", "response_item", "event_msg"].includes(
        String(entry.type),
      )
    )
      return;

    const payload = entry.payload as Record<string, unknown> | undefined;
    if (
      entry.type === "response_item" &&
      (payload?.type === "function_call_output" ||
        payload?.type === "custom_tool_call_output")
    ) {
      // Preserve JSON structure, including the optional shell envelope. Native
      // normalization may need nested exit codes with the matching call context.
      // Unknown output formats stay exact rather than being reinterpreted here.
      const original = payload.output;
      const marker = "\nOutput:\n";
      const at = typeof original === "string" ? original.indexOf(marker) : -1;
      const prefix =
        typeof original === "string" && at >= 0
          ? original.slice(0, at + marker.length)
          : "";
      try {
        const parsed: unknown =
          typeof original === "string"
            ? JSON.parse(original.slice(prefix.length))
            : original;
        const bounded = boundedDetails(parsed);
        const output =
          typeof original === "string"
            ? prefix + JSON.stringify(bounded)
            : bounded;
        // Verify failure/exit evidence under native classifications that inspect
        // nested unified-exec chunks; uncertain shortening remains exact.
        const contexts = [
          undefined,
          { toolName: "Bash", input: {} },
          { toolName: "WriteStdin", input: {} },
        ];
        const facts = (value: unknown) =>
          contexts.map((context) => {
            const normalized = normalizeCodexToolOutputWithContext(
              value,
              context,
            );
            const structured = normalized.structured as
              | { exitCode?: number; interrupted?: boolean }
              | undefined;
            return [
              normalized.isError,
              structured?.exitCode,
              structured?.interrupted,
            ];
          });
        const safe =
          JSON.stringify(facts(original)) === JSON.stringify(facts(output));
        return (
          parseCodexSessionEntry(
            JSON.stringify({
              ...entry,
              payload: { ...payload, output: safe ? output : original },
            }),
          ) ?? undefined
        );
      } catch {
        return parseCodexSessionEntry(JSON.stringify(entry)) ?? undefined;
      }
    }
    if (
      entry.type === "event_msg" &&
      payload &&
      ![
        "user_message",
        "agent_message",
        "task_started",
        "task_complete",
        "turn_aborted",
        "sub_agent_activity",
        "context_compacted",
        "exec_command_end",
        "patch_apply_end",
        "mcp_tool_call_end",
        "item_completed",
        "token_count",
      ].includes(String(payload.type))
    )
      return;
    if (entry.type === "event_msg" && payload?.type === "item_completed") {
      const item = payload.item as Record<string, unknown> | undefined;
      if (
        item?.type === "UserMessage" ||
        (item?.type === "AgentMessage" && item.delivery === "async")
      )
        return parseCodexSessionEntry(JSON.stringify(entry)) ?? undefined;
      if (item?.type !== "CommandExecution") return;
      entry = {
        ...entry,
        payload: {
          ...payload,
          item: {
            type: item.type,
            id: item.id,
            status: item.status,
            parsed_cmd: item.parsed_cmd,
            exit_code: item.exit_code,
          },
        },
      };
    }
    if (entry.type === "response_item" && payload?.type === "reasoning")
      entry = {
        ...entry,
        payload: { ...payload, encrypted_content: undefined },
      };

    if (
      entry.type === "response_item" &&
      payload &&
      !["message", "function_call", "custom_tool_call"].includes(
        String(payload.type),
      )
    )
      entry = { ...entry, payload: boundedDetails(entry.payload) };
    if (
      entry.type === "event_msg" &&
      payload &&
      ![
        "user_message",
        "agent_message",
        "task_complete",
        "context_compacted",
      ].includes(String(payload.type))
    )
      entry = { ...entry, payload: boundedDetails(entry.payload) };
    return parseCodexSessionEntry(JSON.stringify(entry)) ?? undefined;
  }
  // Preserve branch connectors and queued/user prose without alteration.
  if (
    entry.type !== "user" &&
    entry.type !== "assistant" &&
    entry.type !== "system"
  )
    return entry as ClaudeSessionEntry;
  const message = entry.message as Record<string, unknown> | undefined;
  if (message && Array.isArray(message.content))
    entry = {
      ...entry,
      message: {
        ...message,
        content: message.content.map((block: Record<string, unknown>) =>
          ["thinking", "redacted_thinking"].includes(String(block.type))
            ? boundedDetails(block)
            : block.type === "tool_result" &&
                block.is_error !== true &&
                typeof block.content === "string" &&
                !normalizeCodexToolOutputWithContext(block.content).isError &&
                !block.content.includes("_acli")
              ? { ...block, content: boundedDetails(block.content) }
              : block,
        ),
      },
    };
  return entry as ClaudeSessionEntry;
}
async function probe(
  file: FileHandle,
  offset: number,
  metrics?: ConversationReadOptions["metrics"],
) {
  const bytes = Buffer.alloc(Math.min(256, offset));
  const read = await file.read(bytes, 0, bytes.length, offset - bytes.length);
  if (metrics)
    metrics.validationBytesRead =
      (metrics.validationBytesRead ?? 0) + read.bytesRead;
  return bytes;
}

/** Resolves the segments to read, recording the version of each file named. */
async function resolveSegments(
  options: ConversationReadOptions,
  versions: Map<string, Stats>,
): Promise<Segment[]> {
  if (options.provider === "codex") {
    const lineage = await resolveCodexRolloutLineage({
      requestedSessionId: options.sessionId,
      leafFilePath: options.path,
      resolveRolloutPath: async (id) => {
        const path = await options.resolveRolloutPath?.(id);
        if (path) versions.set(path, await stat(path));
        return path ?? null;
      },
      maxSegments: 32,
      signal: options.signal,
    });
    if (lineage.referenceBacked)
      return lineage.segments.map((segment) => ({
        path: segment.filePath,
        end: segment.end?.end_byte_offset,
        startOrdinal: segment.startOrdinal,
        endOrdinal: segment.end?.end_ordinal_exclusive,
      }));
  }
  return [{ path: options.path }];
}

/** Admits an opened segment against its resolved version and the scan budget. */
function admitSegment(
  segment: Segment,
  expected: Stats | undefined,
  before: Stats,
  totals: LineageTotals,
): number {
  if (
    !expected ||
    expected.ino !== before.ino ||
    expected.dev !== before.dev ||
    expected.size !== before.size ||
    expected.mtimeMs !== before.mtimeMs ||
    expected.ctimeMs !== before.ctimeMs
  )
    throw new Error("Conversation lineage changed during acquisition");
  if (!before.isFile() || before.size > MAX_SCAN_BYTES)
    throw new Error("Conversation acquisition exceeds the scan byte budget");
  const end = segment.end ?? before.size;
  totals.scanBytes += end;
  if (totals.scanBytes > MAX_SCAN_BYTES)
    throw new Error("Conversation lineage exceeds the scan byte budget");
  if (end > before.size) throw new Error("Invalid conversation lineage cutoff");
  return end;
}

/** Whether file identity and the boundary probe still match a cached scan. */
async function stillCurrent(
  file: FileHandle,
  before: Stats,
  cached: Cached,
  metrics: ConversationReadOptions["metrics"],
) {
  const { stats } = cached;
  if (
    stats.ino !== before.ino ||
    stats.dev !== before.dev ||
    before.size < stats.size ||
    (before.size === stats.size &&
      (before.mtimeMs !== stats.mtimeMs || before.ctimeMs !== stats.ctimeMs))
  )
    return false;
  return (await probe(file, cached.offset, metrics)).equals(cached.probe);
}

/** Hashes the committed prefix a grown file is about to reuse. */
async function hashPrefix(
  file: FileHandle,
  length: number,
  { signal, metrics }: ConversationReadOptions,
): Promise<Hash> {
  const hasher = createHash("sha256");
  let position = 0;
  while (position < length) {
    signal.throwIfAborted();
    const block = Buffer.alloc(Math.min(64 * 1024, length - position));
    const read = await file.read(block, 0, block.length, position);
    if (!read.bytesRead)
      throw new Error("Conversation changed during acquisition");
    hasher.update(block.subarray(0, read.bytesRead));
    position += read.bytesRead;
    if (metrics)
      metrics.validationBytesRead =
        (metrics.validationBytesRead ?? 0) + read.bytesRead;
  }
  return hasher;
}

/** Reads one segment's records on from what a cached scan already parsed. */
class SegmentScan {
  readonly entries: Native[];
  bytes: number;
  records: number;
  /** Where the record now being read starts; after the scan, the committed end. */
  lineStart: number;
  /** The last record's bytes when it has no newline yet. */
  carry = Buffer.alloc(0);
  ordinal: number | undefined;

  constructor(
    private readonly options: ConversationReadOptions,
    private readonly segment: Segment,
    private readonly totals: LineageTotals,
    readonly hasher: Hash,
    previous: Cached | undefined,
  ) {
    this.entries = previous ? [...previous.entries] : [];
    this.bytes = previous?.bytes ?? 0;
    this.records = previous?.records ?? 0;
    this.lineStart = previous?.offset ?? 0;
  }

  async readTo(file: FileHandle, end: number) {
    const { signal, metrics } = this.options;
    let offset = this.lineStart;
    while (offset < end) {
      signal.throwIfAborted();
      const chunk = Buffer.alloc(Math.min(64 * 1024, end - offset));
      const read = await file.read(chunk, 0, chunk.length, offset);
      if (!read.bytesRead)
        throw new Error("Conversation changed during acquisition");
      if (metrics) metrics.bytesRead += read.bytesRead;
      this.takeChunk(chunk, read.bytesRead, offset);
      offset += read.bytesRead;
    }
  }

  private takeChunk(chunk: Buffer, length: number, offset: number) {
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(10, start);
      const stop = newline < 0 ? length : newline;
      if (this.carry.length + stop - start > MAX_CONVERSATION_RECORD_BYTES)
        throw new Error("Conversation acquisition exceeds the record budget");
      this.carry = Buffer.concat([this.carry, chunk.subarray(start, stop)]);
      if (newline < 0) break;
      if (
        ++this.records > MAX_NATIVE_RECORDS ||
        ++this.totals.records > MAX_NATIVE_RECORDS
      )
        throw new Error("Conversation acquisition exceeds the record budget");
      this.takeLine();
      this.lineStart = offset + newline + 1;
      this.carry = Buffer.alloc(0);
      start = newline + 1;
      if (start === length) break;
    }
  }

  private takeLine() {
    this.hasher.update(this.carry).update("\n");
    const text = this.carry.toString("utf8").trim();
    if (!text) return;
    const raw = JSON.parse(text) as Record<string, unknown>;
    if (!raw || typeof raw !== "object" || typeof raw.type !== "string")
      throw new Error("Unreadable conversation record");
    if (this.inSegment(raw)) this.retainRecord(raw);
    const { metrics } = this.options;
    if (metrics) metrics.parsedRecords++;
  }

  /** Checks lineage order, then whether this segment owns the record. */
  private inSegment(raw: Record<string, unknown>) {
    const { startOrdinal } = this.segment;
    if (startOrdinal === undefined) return true;
    const next = Number(raw.ordinal);
    if (
      !Number.isSafeInteger(next) ||
      (this.ordinal !== undefined && next !== this.ordinal + 1)
    )
      throw new Error("Invalid conversation lineage ordinal");
    this.ordinal = next;
    return next >= startOrdinal && raw.type !== "session_meta";
  }

  private retainRecord(raw: Record<string, unknown>) {
    const { provider } = this.options;
    const value = retain(raw, provider);
    if (!value) return;
    this.bytes += Buffer.byteLength(JSON.stringify(value));
    if (
      this.bytes > MAX_PROJECTION_INPUT_BYTES ||
      this.entries.length >= MAX_PROJECTION_RECORDS
    )
      throw new Error(
        "Conversation retained input exceeds the byte or record budget",
      );
    this.entries.push(
      provider === "codex"
        ? tagCodexEntrySourceByteOffset(
            value as CodexSessionEntry,
            this.lineStart,
          )
        : value,
    );
  }

  /** Refuses a file that moved during the scan or a cutoff it did not meet. */
  assertSettled(before: Stats, after: Stats) {
    if (
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new Error("Conversation changed during acquisition");
    const { end, endOrdinal } = this.segment;
    if (
      end !== undefined &&
      (this.carry.length ||
        (endOrdinal !== undefined && this.ordinal !== endOrdinal - 1))
    )
      throw new Error("Invalid conversation lineage cutoff");
  }
}

/** Four keyed files, 16 MiB retained in total; no watchers or maintenance loop.
 * Cold acquisition scans at most 256 MiB in 64 KiB chunks; warm reads use file
 * identity and append-prefix hashing, retaining only bounded native detail.
 * Growing files hash the old committed prefix before reusing parsed records;
 * unchanged files use generation facts and a small boundary probe.
 */
export class ConversationAcquisition {
  private cache = new Map<string, Cached>();
  private inFlight = new Set<string>();
  // At most 128 cancellable waiters, matching the observation consumer ceiling.
  private waiters = new Set<{ path: string; start: () => void }>();
  private generation = 0;
  private async acquire(path: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.waiters.size >= 128)
      throw new Error("Conversation acquisition capacity reached");
    await new Promise<void>((resolve, reject) => {
      const abort = () => {
        this.waiters.delete(waiter);
        reject(signal.reason);
      };
      const waiter = {
        path,
        start: () => {
          this.waiters.delete(waiter);
          signal.removeEventListener("abort", abort);
          this.inFlight.add(path);
          resolve();
        },
      };
      signal.addEventListener("abort", abort, { once: true });
      this.waiters.add(waiter);
      this.dispatch();
    });
  }
  private dispatch() {
    for (const waiter of this.waiters) {
      if (this.inFlight.size >= 4) break;
      if (!this.inFlight.has(waiter.path)) waiter.start();
    }
  }
  clear() {
    this.generation++;
    this.cache.clear();
  }
  async read(options: ConversationReadOptions): Promise<ConversationInput> {
    options.signal.throwIfAborted();
    await this.acquire(options.path, options.signal);
    const generation = this.generation;
    const metrics = options.metrics;
    if (metrics)
      Object.assign(metrics, {
        bytesRead: 0,
        parsedRecords: 0,
        retainedBytes: 0,
        cacheHit: false,
        validationBytesRead: 0,
      });
    try {
      const versions = new Map<string, Stats>([
        [options.path, await stat(options.path)],
      ]);
      const segments = await resolveSegments(options, versions);
      const totals: LineageTotals = {
        scanBytes: 0,
        records: 0,
        retainedBytes: 0,
      };
      let all: Native[] = [];
      let complete = true;
      for (const segment of segments) {
        options.signal.throwIfAborted();
        const scan = await this.readSegment(
          options,
          segment,
          versions.get(segment.path),
          totals,
          // Frozen lineage segments are small but not cached against append;
          // ordinary single-file sessions get exact warm/incremental reuse.
          segments.length === 1 ? generation : undefined,
        );
        complete &&= scan.carry.length === 0;
        all = all.concat(scan.entries);
      }
      if (metrics) metrics.retainedBytes = totals.retainedBytes;
      options.signal.throwIfAborted();
      return {
        sessionId: options.sessionId,
        messages: normalizeConversationEntries(
          options.provider === "claude"
            ? { provider: "claude", entries: all as ClaudeSessionEntry[] }
            : { provider: "codex", entries: all as CodexSessionEntry[] },
          options.sessionId,
        ) as ConversationInput["messages"],
        activity: "unknown",
        pendingRequests: [],
        sourceCoverage: { complete, earlierOutsideScope: "no" },
      };
    } finally {
      this.inFlight.delete(options.path);
      this.dispatch();
    }
  }

  /** Reads one segment, caching it unless `clear` ran since `generation`. */
  private async readSegment(
    options: ConversationReadOptions,
    segment: Segment,
    expected: Stats | undefined,
    totals: LineageTotals,
    generation: number | undefined,
  ): Promise<SegmentScan> {
    const { metrics } = options;
    const file = await open(segment.path, "r");
    try {
      const before = await file.stat();
      const end = admitSegment(segment, expected, before, totals);
      const key = JSON.stringify([
        options.provider,
        options.sessionId,
        segment.path,
        end === before.size ? null : end,
      ]);
      const { previous, hasher } = await this.reusable(
        key,
        file,
        before,
        options,
      );
      if (metrics) metrics.cacheHit = Boolean(previous);
      const scan = new SegmentScan(options, segment, totals, hasher, previous);
      await scan.readTo(file, end);
      const after = await file.stat();
      scan.assertSettled(before, after);
      totals.retainedBytes += scan.bytes;
      if (totals.retainedBytes > MAX_PROJECTION_INPUT_BYTES)
        throw new Error("Conversation retained input exceeds the byte budget");
      if (generation === this.generation) {
        this.cache.delete(key);
        this.remember(key, {
          digest:
            previous && before.size === previous.stats.size
              ? previous.digest
              : scan.hasher.copy().digest("hex"),
          stats: after,
          offset: scan.lineStart,
          probe: await probe(file, scan.lineStart, metrics),
          entries: scan.entries,
          bytes: scan.bytes,
          records: scan.records,
        });
      }
      return scan;
    } finally {
      await file.close();
    }
  }

  /** The cached scan this file still extends, and the hash to continue from. */
  private async reusable(
    key: string,
    file: FileHandle,
    before: Stats,
    options: ConversationReadOptions,
  ): Promise<{ previous?: Cached; hasher: Hash }> {
    const previous = this.cache.get(key);
    if (
      previous &&
      (await stillCurrent(file, before, previous, options.metrics))
    ) {
      // An unchanged file has no new records, so its stored digest stands.
      if (before.size === previous.stats.size)
        return { previous, hasher: createHash("sha256") };
      const hasher = await hashPrefix(file, previous.offset, options);
      if (hasher.copy().digest("hex") === previous.digest)
        return { previous, hasher };
    }
    return { hasher: createHash("sha256") };
  }

  private remember(key: string, scanned: Cached) {
    this.cache.set(key, scanned);
    while (
      this.cache.size > 4 ||
      [...this.cache.values()].reduce((sum, item) => sum + item.bytes, 0) >
        16 * 1024 * 1024
    )
      this.cache.delete(this.cache.keys().next().value!);
  }
}
