import { realpathSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { getLogger } from "../logging/logger.js";
import type { AntigravityLiveProjection } from "../sdk/providers/antigravity-live-projection.js";
import type { AntigravityLogBoundary } from "../sdk/providers/antigravity-owners.js";
import type { SDKMessage } from "../sdk/types.js";
import {
  loadSqliteDriver,
  type SqliteDatabase,
  type SqliteStatement,
} from "../storage/sqlite.js";
import type { Message } from "../supervisor/types.js";
import { antigravityStepMessageId } from "./antigravity-log-projection.js";
import {
  type AntigravityLogWindow,
  type AntigravityLogWindowRequest,
  antigravityMessageStep,
  readAntigravityLogWindow,
} from "./antigravity-log-window.js";
import { ANTIGRAVITY_SESSION_ID } from "./antigravity-metadata.js";
import type { AntigravityTurnScope } from "./antigravity-subagent-links.js";

/**
 * Bounded, read-only recovery of unlogged Antigravity `ERROR_MESSAGE` steps
 * (`step_type = 17`, e.g. HTTP 429 `QUOTA_EXHAUSTED`) written to
 * `conversations/<id>.db` when `agy` does not append them to
 * `brain/<id>/.system_generated/logs/transcript_full.jsonl`.
 *
 * Databases without both `-wal` and `-shm` sidecars are opened via SQLite's
 * `immutable=1` URI option so reading never creates `-wal` or `-shm` sidecars
 * in the native store.
 */

const STEP_TYPE_ERROR_MESSAGE = 17;
const MAX_STEP_PAYLOAD_BYTES = 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_ERROR_STRING_BYTES = 8 * 1024;
const DEFAULT_ERROR_ROW_LIMIT = 64;

/** Reasonable UTC epoch bounds (2000-01-01 to 2100-01-01) for protobuf Timestamps. */
const MIN_TIMESTAMP_SECONDS = 946_684_800;
const MAX_TIMESTAMP_SECONDS = 4_102_444_800;

let loggedUnexpectedDbError = false;

interface DecodedAntigravityDbError {
  error: string;
  timestamp?: string;
  shortMessage?: string;
  httpStatus?: number;
  rpcStatus?: string;
  rpcReason?: string;
  quotaResetAt?: string;
  quotaResetDelay?: string;
}

export interface AntigravityDbErrorStep extends DecodedAntigravityDbError {
  step: number;
}

interface ReadAntigravityDbErrorsOptions {
  /** Physical `conversations` directory. */
  scope: string;
  conversationId: string;
  /** Only return steps strictly greater than this step index. */
  afterStep?: number;
  /** Only return steps strictly less than this step index. */
  beforeStep?: number;
  /** Disjoint/overlapping exclusive `(afterStep, beforeStep)` ranges queried independently in one DB open. */
  ranges?: ReadonlyArray<readonly [number, number]>;
  /** Maximum rows to read per range from SQLite. */
  limit?: number;
}

function readVarint(
  bytes: Uint8Array,
  offset: number,
  end: number,
): { value: bigint; next: number } | undefined {
  let value = 0n;
  let shift = 0n;
  let pos = offset;
  for (let i = 0; i < 10; i++) {
    if (pos >= end) return undefined;
    const byte = bytes[pos++]!;
    value |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) return { value, next: pos };
    shift += 7n;
  }
  return undefined;
}

function walkProtobufFields(
  bytes: Uint8Array,
  start: number,
  end: number,
  visit: (
    fieldNumber: number,
    wireType: number,
    value: bigint | Uint8Array,
  ) => void,
): void {
  let pos = start;
  while (pos < end) {
    const tag = readVarint(bytes, pos, end);
    if (!tag) return;
    pos = tag.next;
    const fieldNumber = Number(tag.value >> 3n);
    const wireType = Number(tag.value & 7n);
    if (!Number.isSafeInteger(fieldNumber) || fieldNumber <= 0) return;
    if (wireType === 0) {
      const value = readVarint(bytes, pos, end);
      if (!value) return;
      pos = value.next;
      visit(fieldNumber, 0, value.value);
    } else if (wireType === 1) {
      if (pos + 8 > end) return;
      pos += 8;
    } else if (wireType === 2) {
      const len = readVarint(bytes, pos, end);
      if (!len || len.value > BigInt(end - len.next)) return;
      const byteLen = Number(len.value);
      pos = len.next;
      visit(fieldNumber, 2, bytes.subarray(pos, pos + byteLen));
      pos += byteLen;
    } else if (wireType === 5) {
      if (pos + 4 > end) return;
      pos += 4;
    } else {
      return;
    }
  }
}

function toSafeInt(value: bigint): number | undefined {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(value);
}

function decodeUtf8Bounded(bytes: Uint8Array): string | undefined {
  if (bytes.byteLength === 0) return undefined;
  let end = bytes.byteLength;
  if (end > MAX_ERROR_STRING_BYTES) {
    end = MAX_ERROR_STRING_BYTES;
    // Back out of any multi-byte UTF-8 sequence straddling the byte limit.
    while (end > 0 && (bytes[end]! & 0xc0) === 0x80) end--;
  }
  if (end === 0) return undefined;
  const slice = end < bytes.byteLength ? bytes.subarray(0, end) : bytes;
  const text = Buffer.from(
    slice.buffer,
    slice.byteOffset,
    slice.byteLength,
  ).toString("utf8");
  const trimmed = text.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function decodeProtobufTimestamp(bytes: Uint8Array): string | undefined {
  let seconds: number | undefined;
  let nanos = 0;
  walkProtobufFields(bytes, 0, bytes.byteLength, (field, wireType, value) => {
    if (wireType !== 0 || typeof value !== "bigint") return;
    if (field === 1) seconds = toSafeInt(value);
    else if (field === 2) {
      const parsed = toSafeInt(value);
      if (parsed !== undefined && parsed >= 0 && parsed < 1_000_000_000) {
        nanos = parsed;
      }
    }
  });
  if (
    seconds === undefined ||
    seconds < MIN_TIMESTAMP_SECONDS ||
    seconds > MAX_TIMESTAMP_SECONDS
  ) {
    return undefined;
  }
  const ms = seconds * 1000 + Math.floor(nanos / 1_000_000);
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function decodeMetadataTimestamp(bytes: Uint8Array): string | undefined {
  let timestamp: string | undefined;
  walkProtobufFields(bytes, 0, bytes.byteLength, (field, wireType, value) => {
    if (field === 1 && wireType === 2 && value instanceof Uint8Array) {
      timestamp ??= decodeProtobufTimestamp(value);
    }
  });
  return timestamp;
}

interface DecodedErrorDetails {
  error: string;
  shortMessage?: string;
  httpStatus?: number;
  rpcStatus?: string;
  rpcReason?: string;
  quotaResetAt?: string;
  quotaResetDelay?: string;
}

function readValidHttpStatus(value: unknown): number | undefined {
  if (typeof value === "bigint") {
    const num = toSafeInt(value);
    return num !== undefined && num >= 100 && num <= 599 ? num : undefined;
  }
  if (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 100 &&
    value <= 599
  ) {
    return value;
  }
  return undefined;
}

function readCleanString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function extractRpcDetailFields(
  detail: unknown,
  out: {
    rpcReason?: string;
    quotaResetAt?: string;
    quotaResetDelay?: string;
  },
): void {
  if (!detail || typeof detail !== "object") return;
  const record = detail as Record<string, unknown>;
  out.rpcReason ??= readCleanString(record.reason);
  const metadata = record.metadata;
  if (metadata && typeof metadata === "object") {
    const meta = metadata as Record<string, unknown>;
    const resetTs = readCleanString(meta.quotaResetTimeStamp);
    if (resetTs && !Number.isNaN(Date.parse(resetTs))) {
      out.quotaResetAt ??= resetTs;
    }
    out.quotaResetDelay ??= readCleanString(meta.quotaResetDelay);
  }
}

function decodeErrorDetails(
  bytes: Uint8Array,
): DecodedErrorDetails | undefined {
  let shortMsg: string | undefined;
  let fullMsg: string | undefined;
  let altMsg: string | undefined;
  let rawJsonBody: string | undefined;
  let httpStatus: number | undefined;
  let rpcStatus: string | undefined;
  const rpcMeta: {
    rpcReason?: string;
    quotaResetAt?: string;
    quotaResetDelay?: string;
  } = {};

  walkProtobufFields(bytes, 0, bytes.byteLength, (field, wireType, value) => {
    if (field === 7 && wireType === 0) {
      httpStatus ??= readValidHttpStatus(value);
      return;
    }
    if (wireType !== 2 || !(value instanceof Uint8Array)) return;
    if (field === 1) shortMsg ??= decodeUtf8Bounded(value);
    else if (field === 2) fullMsg ??= decodeUtf8Bounded(value);
    else if (field === 5) rawJsonBody ??= decodeUtf8Bounded(value);
    else if (field === 9) altMsg ??= decodeUtf8Bounded(value);
    else if (field === 10) {
      const detailJson = decodeUtf8Bounded(value);
      if (detailJson) {
        try {
          extractRpcDetailFields(JSON.parse(detailJson), rpcMeta);
        } catch {
          // Ignore malformed detail entries.
        }
      }
    }
  });

  if (rawJsonBody) {
    try {
      const parsed = JSON.parse(rawJsonBody) as {
        error?: {
          code?: unknown;
          status?: unknown;
          details?: unknown[];
        };
      };
      const errObj = parsed?.error;
      if (errObj && typeof errObj === "object") {
        httpStatus ??= readValidHttpStatus(errObj.code);
        rpcStatus ??= readCleanString(errObj.status);
        if (Array.isArray(errObj.details)) {
          for (const detail of errObj.details) {
            extractRpcDetailFields(detail, rpcMeta);
          }
        }
      }
    } catch {
      // Ignore non-JSON response bodies.
    }
  }

  const error = fullMsg ?? shortMsg ?? altMsg;
  if (!error) return undefined;
  return {
    error,
    ...(shortMsg ? { shortMessage: shortMsg } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(rpcStatus ? { rpcStatus } : {}),
    ...(rpcMeta.rpcReason ? { rpcReason: rpcMeta.rpcReason } : {}),
    ...(rpcMeta.quotaResetAt ? { quotaResetAt: rpcMeta.quotaResetAt } : {}),
    ...(rpcMeta.quotaResetDelay
      ? { quotaResetDelay: rpcMeta.quotaResetDelay }
      : {}),
  };
}

function decodeErrorMessageContainer(
  bytes: Uint8Array,
): DecodedErrorDetails | undefined {
  let details: DecodedErrorDetails | undefined;
  walkProtobufFields(bytes, 0, bytes.byteLength, (field, wireType, value) => {
    if (field === 3 && wireType === 2 && value instanceof Uint8Array) {
      details ??= decodeErrorDetails(value);
    }
  });
  return details;
}

/**
 * Decode a `step_type = 17` (`ERROR_MESSAGE`) `step_payload` protobuf blob
 * (with optional `metadata` column fallback for the timestamp). Never throws.
 */
export function decodeAntigravityErrorStepPayload(
  stepPayload: Uint8Array | null | undefined,
  metadata?: Uint8Array | null | undefined,
): DecodedAntigravityDbError | undefined {
  if (
    !(stepPayload instanceof Uint8Array) ||
    stepPayload.byteLength === 0 ||
    stepPayload.byteLength > MAX_STEP_PAYLOAD_BYTES
  ) {
    return undefined;
  }
  let mismatchedType = false;
  let timestamp: string | undefined;
  let details: DecodedErrorDetails | undefined;
  walkProtobufFields(
    stepPayload,
    0,
    stepPayload.byteLength,
    (field, wireType, value) => {
      if (field === 1 && wireType === 0 && typeof value === "bigint") {
        if (value !== BigInt(STEP_TYPE_ERROR_MESSAGE)) mismatchedType = true;
      } else if (field === 5 && wireType === 2 && value instanceof Uint8Array) {
        timestamp ??= decodeMetadataTimestamp(value);
      } else if (
        field === 24 &&
        wireType === 2 &&
        value instanceof Uint8Array
      ) {
        details ??= decodeErrorMessageContainer(value);
      }
    },
  );
  if (mismatchedType || !details) return undefined;
  if (
    !timestamp &&
    metadata instanceof Uint8Array &&
    metadata.byteLength > 0 &&
    metadata.byteLength <= MAX_METADATA_BYTES
  ) {
    timestamp = decodeMetadataTimestamp(metadata);
  }
  return {
    ...details,
    ...(timestamp ? { timestamp } : {}),
  };
}

function assertConversationFileInStoreSync(
  physicalScope: string,
  filePath: string,
  required: boolean,
): boolean {
  let physical: string;
  try {
    physical = realpathSync(filePath);
  } catch (error) {
    if (!required && (error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return false;
    }
    throw error;
  }
  if (
    dirname(physical) !== physicalScope ||
    basename(physical) !== basename(filePath)
  ) {
    throw new Error("Antigravity conversation database escapes its store");
  }
  if (!statSync(physical).isFile()) {
    throw new Error("Invalid Antigravity conversation database file");
  }
  return true;
}

/**
 * Read bounded `step_type = 17` (`ERROR_MESSAGE`) rows from
 * `conversations/<conversationId>.db` within `(afterStep, beforeStep)`.
 * Uses `immutable=1` unless both `-wal` and `-shm` exist so cold reads never
 * create `-wal` or `-shm` sidecars. Degrades gracefully to `[]` on any error.
 */
export function readAntigravityDbErrorSteps(
  options: ReadAntigravityDbErrorsOptions,
): AntigravityDbErrorStep[] {
  const { scope, conversationId } = options;
  if (!ANTIGRAVITY_SESSION_ID.test(conversationId)) return [];
  const limit = Math.max(
    1,
    Math.min(options.limit ?? DEFAULT_ERROR_ROW_LIMIT, 256),
  );
  const rawRanges: Array<readonly [number, number]> = options.ranges
    ? [...options.ranges]
    : [
        [
          options.afterStep ?? -1,
          options.beforeStep ?? Number.MAX_SAFE_INTEGER,
        ],
      ];
  const validRanges = rawRanges
    .filter(([start, end]) => end > start + 1)
    .sort((a, b) => a[0] - b[0]);
  if (validRanges.length === 0) return [];
  const mergedRanges: Array<[number, number]> = [];
  for (const [start, end] of validRanges) {
    const prev = mergedRanges[mergedRanges.length - 1];
    if (prev && start < prev[1]) {
      if (end > prev[1]) prev[1] = end;
    } else {
      mergedRanges.push([start, end]);
    }
  }

  let dbPath: string;
  let hasWal: boolean;
  let hasShm: boolean;
  try {
    const physicalScope = realpathSync(scope);
    dbPath = join(physicalScope, `${conversationId}.db`);
    if (!assertConversationFileInStoreSync(physicalScope, dbPath, false)) {
      return [];
    }
    hasWal = assertConversationFileInStoreSync(
      physicalScope,
      `${dbPath}-wal`,
      false,
    );
    hasShm = assertConversationFileInStoreSync(
      physicalScope,
      `${dbPath}-shm`,
      false,
    );
  } catch {
    return [];
  }

  let db: SqliteDatabase | undefined;
  let stmt: SqliteStatement | undefined;
  try {
    const driver = loadSqliteDriver();
    if (!driver) return [];
    const target =
      hasWal && hasShm ? dbPath : `${pathToFileURL(dbPath).href}?immutable=1`;
    db = driver.open(target, { readOnly: true });
    stmt = db.prepare(
      `SELECT idx, step_payload, metadata
       FROM steps
       WHERE step_type = ?
         AND idx > ?
         AND idx < ?
         AND step_payload IS NOT NULL
         AND length(step_payload) <= ?
       ORDER BY idx ASC
       LIMIT ?`,
    );
    const out: AntigravityDbErrorStep[] = [];
    const seenSteps = new Set<number>();
    for (const [rangeStart, rangeEnd] of mergedRanges) {
      if (out.length >= 256) break;
      const rows = stmt.all<{
        idx?: unknown;
        step_payload?: unknown;
        metadata?: unknown;
      }>(
        STEP_TYPE_ERROR_MESSAGE,
        rangeStart,
        rangeEnd,
        MAX_STEP_PAYLOAD_BYTES,
        Math.min(limit, 256 - out.length),
      );
      for (const row of rows) {
        if (
          typeof row.idx !== "number" ||
          !Number.isSafeInteger(row.idx) ||
          row.idx < 0 ||
          seenSteps.has(row.idx)
        ) {
          continue;
        }
        const decoded = decodeAntigravityErrorStepPayload(
          row.step_payload instanceof Uint8Array ? row.step_payload : undefined,
          row.metadata instanceof Uint8Array ? row.metadata : undefined,
        );
        if (decoded) {
          seenSteps.add(row.idx);
          out.push({ step: row.idx, ...decoded });
        }
      }
    }
    return out;
  } catch (error) {
    if (!loggedUnexpectedDbError) {
      loggedUnexpectedDbError = true;
      getLogger().warn(
        { err: error, conversationId },
        "Failed to read unlogged Antigravity DB error steps; falling back to log-only history",
      );
    }
    return [];
  } finally {
    try {
      stmt?.finalize();
    } catch {
      // Ignore cleanup errors.
    }
    try {
      db?.close();
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function openAntigravityConversationDbReadOnly(
  scope: string,
  conversationId: string,
): SqliteDatabase | undefined {
  if (!ANTIGRAVITY_SESSION_ID.test(conversationId)) return undefined;
  let dbPath: string;
  let hasWal: boolean;
  let hasShm: boolean;
  try {
    const physicalScope = realpathSync(scope);
    dbPath = join(physicalScope, `${conversationId}.db`);
    if (!assertConversationFileInStoreSync(physicalScope, dbPath, false)) {
      return undefined;
    }
    hasWal = assertConversationFileInStoreSync(
      physicalScope,
      `${dbPath}-wal`,
      false,
    );
    hasShm = assertConversationFileInStoreSync(
      physicalScope,
      `${dbPath}-shm`,
      false,
    );
  } catch {
    return undefined;
  }

  const driver = loadSqliteDriver();
  if (!driver) return undefined;
  const target =
    hasWal && hasShm ? dbPath : `${pathToFileURL(dbPath).href}?immutable=1`;
  return driver.open(target, { readOnly: true });
}

/**
 * O(1) tail check on `conversations/<conversationId>.db`: returns the decoded
 * error step only when the latest recorded step in the conversation is a
 * `step_type = 17` (`ERROR_MESSAGE`) row. Never creates `-wal`/`-shm` sidecars.
 */
export function readAntigravityLatestStepError(
  scope: string,
  conversationId: string,
): AntigravityDbErrorStep | undefined {
  let db: SqliteDatabase | undefined;
  let stmt: SqliteStatement | undefined;
  try {
    db = openAntigravityConversationDbReadOnly(scope, conversationId);
    if (!db) return undefined;
    stmt = db.prepare(
      `SELECT idx, step_type, step_payload, metadata
       FROM steps
       ORDER BY idx DESC
       LIMIT 1`,
    );
    const row = stmt.get<{
      idx?: unknown;
      step_type?: unknown;
      step_payload?: unknown;
      metadata?: unknown;
    }>();
    if (
      !row ||
      row.step_type !== STEP_TYPE_ERROR_MESSAGE ||
      typeof row.idx !== "number" ||
      !Number.isSafeInteger(row.idx) ||
      row.idx < 0
    ) {
      return undefined;
    }
    const decoded = decodeAntigravityErrorStepPayload(
      row.step_payload instanceof Uint8Array ? row.step_payload : undefined,
      row.metadata instanceof Uint8Array ? row.metadata : undefined,
    );
    return decoded ? { step: row.idx, ...decoded } : undefined;
  } catch {
    return undefined;
  } finally {
    try {
      stmt?.finalize();
    } catch {
      // Ignore cleanup errors.
    }
    try {
      db?.close();
    } catch {
      // Ignore cleanup errors.
    }
  }
}

function antigravityDbErrorMessage(
  conversationId: string,
  row: AntigravityDbErrorStep,
): Message {
  return {
    type: "error",
    uuid: antigravityStepMessageId(conversationId, row.step),
    session_id: conversationId,
    ...(row.timestamp ? { timestamp: row.timestamp } : {}),
    error: row.error,
    ...(row.httpStatus !== undefined
      ? { antigravityHttpStatus: row.httpStatus }
      : {}),
    ...(row.rpcStatus ? { antigravityRpcStatus: row.rpcStatus } : {}),
    ...(row.rpcReason ? { antigravityRpcReason: row.rpcReason } : {}),
    ...(row.shortMessage ? { antigravityShortMessage: row.shortMessage } : {}),
    ...(row.quotaResetAt ? { antigravityQuotaResetAt: row.quotaResetAt } : {}),
    ...(row.quotaResetDelay
      ? { antigravityQuotaResetDelay: row.quotaResetDelay }
      : {}),
  };
}

function pushDbErrorWithPlannerDedup(
  out: Message[],
  conversationId: string,
  row: AntigravityDbErrorStep,
): void {
  const prev = out.at(-1);
  if (
    prev &&
    prev.type === "error" &&
    typeof prev.uuid === "string" &&
    prev.uuid.endsWith(":error") &&
    typeof prev.error === "string" &&
    prev.error.length > 0 &&
    row.error.includes(prev.error)
  ) {
    // Match antigravity-log-projection: an immediately following ERROR_MESSAGE
    // that repeats the planner's error replaces the duplicate planner row.
    out.pop();
  }
  out.push(antigravityDbErrorMessage(conversationId, row));
}

function mergeDbErrorsInOrder(
  conversationId: string,
  messages: readonly Message[],
  dbErrors: readonly AntigravityDbErrorStep[],
): Message[] {
  const out: Message[] = [];
  let errIdx = 0;
  for (const message of messages) {
    const msgStep = antigravityMessageStep(
      conversationId,
      String(message.uuid ?? ""),
    );
    while (
      errIdx < dbErrors.length &&
      msgStep !== undefined &&
      dbErrors[errIdx]!.step < msgStep
    ) {
      pushDbErrorWithPlannerDedup(out, conversationId, dbErrors[errIdx++]!);
    }
    out.push(message);
  }
  while (errIdx < dbErrors.length) {
    pushDbErrorWithPlannerDedup(out, conversationId, dbErrors[errIdx++]!);
  }
  return out;
}

/**
 * Splice unlogged `step_type = 17` errors from `<id>.db` across a window's
 * step gaps (mid-conversation or behind a resumed owner's `boundary`) and past
 * `window.last.step` on cold reads reaching the end of the log, while avoiding
 * extra DB opens on normal contiguous logs.
 */
export async function spliceAntigravityDbErrors(options: {
  scope: string;
  conversationId: string;
  request: AntigravityLogWindowRequest;
  window: AntigravityLogWindow;
  boundary?: AntigravityLogBoundary;
  summaryStepCount?: number;
  readLatestWindow: () => Promise<AntigravityLogWindow>;
}): Promise<AntigravityLogWindow> {
  const { scope, conversationId, request, window, boundary, summaryStepCount } =
    options;
  if (window.status !== "known") return window;

  if (request.kind === "before" && window.anchor === "missed") {
    const cursorStep = antigravityMessageStep(
      conversationId,
      request.messageId,
    );
    if (
      cursorStep === undefined ||
      request.messageId !== antigravityStepMessageId(conversationId, cursorStep)
    ) {
      return window;
    }
    if (boundary && cursorStep > boundary.step) return window;
    if (
      !boundary &&
      summaryStepCount !== undefined &&
      summaryStepCount <= cursorStep
    ) {
      return window;
    }
    const cursorMatch = readAntigravityDbErrorSteps({
      scope,
      conversationId,
      afterStep: cursorStep - 1,
      beforeStep: cursorStep + 1,
      limit: 1,
    });
    if (cursorMatch.length === 0) return window;
    const latest = await options.readLatestWindow();
    if (
      latest.status !== "known" ||
      !latest.last ||
      cursorStep <= latest.last.step
    ) {
      return window;
    }
    const ranges: Array<[number, number]> = [
      ...(latest.stepGaps ?? []),
      [latest.last.step, cursorStep],
    ];
    const dbErrors = readAntigravityDbErrorSteps({
      scope,
      conversationId,
      ranges,
    });
    const seen = new Set(latest.messages.map((m) => m.uuid));
    const filtered = dbErrors.filter(
      (row) => !seen.has(antigravityStepMessageId(conversationId, row.step)),
    );
    return {
      ...latest,
      messages: mergeDbErrorsInOrder(conversationId, latest.messages, filtered),
      anchor: "found",
    };
  }

  if (request.kind === "head") return window;

  const ranges: Array<[number, number]> = [];
  if (window.stepGaps) {
    for (const [start, end] of window.stepGaps) {
      const cappedEnd = boundary ? Math.min(end, boundary.step + 1) : end;
      if (cappedEnd > start + 1) ranges.push([start, cappedEnd]);
    }
  }

  if (request.kind === "before" && window.messages.length > 0) {
    const cursorStep = antigravityMessageStep(
      conversationId,
      request.messageId,
    );
    let lastShownStep: number | undefined;
    for (let i = window.messages.length - 1; i >= 0; i--) {
      const msgUuid = window.messages[i]?.uuid;
      const step =
        typeof msgUuid === "string"
          ? antigravityMessageStep(conversationId, msgUuid)
          : undefined;
      if (step !== undefined) {
        lastShownStep = step;
        break;
      }
    }
    if (cursorStep !== undefined && lastShownStep !== undefined) {
      const cappedEnd = boundary
        ? Math.min(cursorStep, boundary.step + 1)
        : cursorStep;
      if (cappedEnd > lastShownStep + 1) {
        ranges.push([lastShownStep, cappedEnd]);
      }
    }
  }

  const readsToEnd =
    request.kind === "latest" ||
    request.kind === "complete" ||
    request.kind === "after";
  if (readsToEnd && window.last) {
    const lastLogStep = window.last.step;
    if (boundary) {
      if (lastLogStep < boundary.step) {
        ranges.push([lastLogStep, boundary.step + 1]);
      }
    } else if (
      summaryStepCount === undefined ||
      summaryStepCount > lastLogStep + 1
    ) {
      ranges.push([lastLogStep, Number.MAX_SAFE_INTEGER]);
    }
  }

  if (ranges.length === 0) return window;

  const seen = new Set(window.messages.map((m) => m.uuid));
  const dbErrors = readAntigravityDbErrorSteps({
    scope,
    conversationId,
    ranges,
  }).filter(
    (row) => !seen.has(antigravityStepMessageId(conversationId, row.step)),
  );
  if (dbErrors.length === 0) return window;

  const resolvedAfterAnchor =
    request.kind === "after" &&
    window.anchor === "missed" &&
    dbErrors.some(
      (row) =>
        antigravityStepMessageId(conversationId, row.step) ===
        request.messageId,
    );
  return {
    ...window,
    messages: mergeDbErrorsInOrder(conversationId, window.messages, dbErrors),
    ...(resolvedAfterAnchor ? { anchor: "found" as const } : {}),
  };
}

/**
 * Turn-end check for live ACP turns that settled without assistant text output,
 * a JSON-RPC error, or Cancel: surface any unlogged `step_type = 17` error
 * (e.g. `QUOTA_EXHAUSTED`) written to `<id>.db` past the turn's start, resume
 * point, and log end.
 */
export async function publishUnloggedAntigravityTurnErrors(
  scope: string,
  sessionId: string,
  turnPromptScopes: readonly AntigravityTurnScope[],
  live: Pick<
    AntigravityLiveProjection,
    "opened" | "boundary" | "has" | "retired"
  >,
  publish: (message: SDKMessage) => void,
  options?: { requireTerminalStep?: boolean },
): Promise<void> {
  const verifiedSteps = turnPromptScopes
    .map((s) => s.verifiedUserStep)
    .filter((s): s is number => s !== undefined);
  const turnStartStep =
    verifiedSteps.length > 0
      ? Math.min(...verifiedSteps)
      : (turnPromptScopes[0]?.afterStepExclusive ?? live.boundary.step);
  let lastLoggedStep = -1;
  try {
    const head = await readAntigravityLogWindow({
      scope,
      conversationId: sessionId,
      ownerLive: false,
      request: { kind: "head" },
    });
    if (head.status === "unknown") return;
    if (head.status === "known" && head.last) lastLoggedStep = head.last.step;
  } catch {
    return;
  }
  const afterStep = Math.max(
    turnStartStep,
    live.opened.step,
    live.boundary.step,
    lastLoggedStep,
  );
  const dbErrors = options?.requireTerminalStep
    ? (() => {
        const latest = readAntigravityLatestStepError(scope, sessionId);
        return latest && latest.step > afterStep ? [latest] : [];
      })()
    : readAntigravityDbErrorSteps({
        scope,
        conversationId: sessionId,
        afterStep,
      });
  for (const row of dbErrors) {
    const message = antigravityDbErrorMessage(sessionId, row) as SDKMessage;
    if (
      message.uuid &&
      !live.has(message.uuid) &&
      !live.retired(message.uuid)
    ) {
      publish(message);
    }
  }
}
