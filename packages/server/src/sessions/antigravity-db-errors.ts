import type { Stats } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { getLogger } from "../logging/logger.js";
import type { AntigravityLiveProjection } from "../sdk/providers/antigravity-live-projection.js";
import type { AntigravityLogBoundary } from "../sdk/providers/antigravity-log-boundary.js";
import type { SDKMessage } from "../sdk/types.js";
import {
  getProviderSqliteWorker,
  type ProviderSqliteWorkerHost,
} from "../storage/provider-sqlite-worker-host.js";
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
  workerHost?: ProviderSqliteWorkerHost;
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

/**
 * Read bounded `step_type = 17` (`ERROR_MESSAGE`) rows from
 * `conversations/<conversationId>.db` within `(afterStep, beforeStep)`.
 * Uses `immutable=1` unless both `-wal` and `-shm` exist so cold reads never
 * create `-wal` or `-shm` sidecars. Degrades gracefully to `[]` on any error.
 */
export async function readAntigravityDbErrorSteps(
  options: ReadAntigravityDbErrorsOptions,
): Promise<AntigravityDbErrorStep[]> {
  const { scope, conversationId } = options;
  if (!ANTIGRAVITY_SESSION_ID.test(conversationId)) return [];
  const limit = Math.max(1, Math.min(options.limit ?? 64, 256));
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

  try {
    return await (options.workerHost ?? getProviderSqliteWorker()).run<
      AntigravityDbErrorStep[]
    >({
      op: "antigravity.errorRanges",
      scope,
      conversationId,
      ranges: mergedRanges,
      limit,
    });
  } catch (error) {
    if (!loggedUnexpectedDbError) {
      loggedUnexpectedDbError = true;
      getLogger().warn(
        { err: error, conversationId },
        "Failed to read unlogged Antigravity DB error steps; falling back to log-only history",
      );
    }
    return [];
  }
}

const MAX_LATEST_STEP_ERROR_CACHE_ENTRIES = 64;

interface LatestStepErrorCacheEntry {
  stamp: string;
  value: AntigravityDbErrorStep | undefined;
}

interface LatestStepErrorInFlight {
  /** Stamp verified before dispatch, or undefined for an unprimed cold read. */
  stamp: string | undefined;
  promise: Promise<AntigravityDbErrorStep | undefined>;
}

interface LatestStepErrorHostCache {
  entries: Map<string, LatestStepErrorCacheEntry>;
  inFlight: Map<string, LatestStepErrorInFlight>;
}

const latestStepErrorCaches = new WeakMap<
  ProviderSqliteWorkerHost,
  LatestStepErrorHostCache
>();

function getLatestStepErrorCache(
  workerHost: ProviderSqliteWorkerHost,
): LatestStepErrorHostCache {
  let cache = latestStepErrorCaches.get(workerHost);
  if (!cache) {
    cache = { entries: new Map(), inFlight: new Map() };
    latestStepErrorCaches.set(workerHost, cache);
  }
  return cache;
}

function statStamp(info: Stats): string {
  return `${info.dev}:${info.ino}:${info.mtimeMs}:${info.ctimeMs}:${info.size}`;
}

async function statInStoreOptional(
  storeDir: string,
  filePath: string,
): Promise<Stats | null | "invalid"> {
  let physical: string;
  try {
    physical = await realpath(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return "invalid";
  }
  const expectedName = basename(filePath);
  if (dirname(physical) !== storeDir || basename(physical) !== expectedName) {
    return "invalid";
  }
  try {
    const info = await stat(physical);
    return info.isFile() ? info : "invalid";
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    return "invalid";
  }
}

async function readConversationDbStamp(
  scope: string,
  conversationId: string,
): Promise<string | undefined> {
  let physicalScope: string;
  try {
    physicalScope = await realpath(scope);
  } catch {
    return undefined;
  }
  if (physicalScope !== scope) return undefined;
  const dbPath = join(physicalScope, `${conversationId}.db`);
  const [dbInfo, walInfo, shmInfo] = await Promise.all([
    statInStoreOptional(physicalScope, dbPath),
    statInStoreOptional(physicalScope, `${dbPath}-wal`),
    statInStoreOptional(physicalScope, `${dbPath}-shm`),
  ]);
  if (!dbInfo || dbInfo === "invalid") return undefined;
  if (walInfo === "invalid" || shmInfo === "invalid") return undefined;
  return `${statStamp(dbInfo)}|${walInfo ? statStamp(walInfo) : "none"}|${shmInfo ? "shm" : "none"}`;
}

function storeLatestStepErrorCache(
  entries: Map<string, LatestStepErrorCacheEntry>,
  key: string,
  entry: LatestStepErrorCacheEntry,
): void {
  entries.delete(key);
  entries.set(key, entry);
  if (entries.size > MAX_LATEST_STEP_ERROR_CACHE_ENTRIES) {
    const oldest = entries.keys().next().value;
    if (oldest !== undefined) entries.delete(oldest);
  }
}

function cloneStepError(
  step: AntigravityDbErrorStep | undefined,
): AntigravityDbErrorStep | undefined {
  return step ? { ...step } : undefined;
}

function fetchLatestStepError(
  cache: LatestStepErrorHostCache,
  key: string,
  scope: string,
  conversationId: string,
  workerHost: ProviderSqliteWorkerHost,
  expectedStamp: string | undefined,
): Promise<AntigravityDbErrorStep | undefined> {
  const existing = cache.inFlight.get(key);
  if (
    existing &&
    (expectedStamp === undefined || existing.stamp === expectedStamp)
  ) {
    return existing.promise;
  }
  const job: LatestStepErrorInFlight = {
    stamp: expectedStamp,
    promise: workerHost
      .run<{
        step: AntigravityDbErrorStep | undefined;
        stamp: string | undefined;
      }>({
        op: "antigravity.latestError",
        scope,
        conversationId,
        includeStamp: true,
      })
      .then(
        (result) => {
          if (result.stamp !== undefined) {
            storeLatestStepErrorCache(cache.entries, key, {
              stamp: result.stamp,
              value: result.step,
            });
          } else {
            cache.entries.delete(key);
          }
          return result.step;
        },
        (error) => {
          cache.entries.delete(key);
          if (!loggedUnexpectedDbError) {
            loggedUnexpectedDbError = true;
            getLogger().warn(
              { err: error, conversationId },
              "Failed to read latest Antigravity DB error step",
            );
          }
          return undefined;
        },
      )
      .finally(() => {
        if (cache.inFlight.get(key) === job) {
          cache.inFlight.delete(key);
        }
      }),
  };
  cache.inFlight.set(key, job);
  return job.promise;
}

/**
 * O(1) tail check on `conversations/<conversationId>.db`: returns the decoded
 * error step only when the latest recorded step in the conversation is a
 * `step_type = 17` (`ERROR_MESSAGE`) row. Uses `CASE` so non-error payloads
 * are never copied into JS, and opens cold DBs with `immutable=1` to avoid
 * creating `-wal`/`-shm` sidecars.
 *
 * Results are cached per `workerHost` (bounded LRU + in-flight coalescing) and
 * revalidated with cheap async `realpath` + `stat` checks on `<id>.db` and its
 * optional `-wal`/`-shm` sidecars without ever holding open SQLite handles on
 * stopped conversation databases.
 */
export async function readAntigravityLatestStepError(
  scope: string,
  conversationId: string,
  workerHost: ProviderSqliteWorkerHost = getProviderSqliteWorker(),
): Promise<AntigravityDbErrorStep | undefined> {
  if (!ANTIGRAVITY_SESSION_ID.test(conversationId)) return undefined;
  const cache = getLatestStepErrorCache(workerHost);
  const key = `${scope}\0${conversationId}`;
  const cached = cache.entries.get(key);
  if (!cached) {
    return cloneStepError(
      await fetchLatestStepError(
        cache,
        key,
        scope,
        conversationId,
        workerHost,
        undefined,
      ),
    );
  }
  const currentStamp = await readConversationDbStamp(scope, conversationId);
  if (!currentStamp) {
    cache.entries.delete(key);
    return undefined;
  }
  const latestCached = cache.entries.get(key);
  if (latestCached && latestCached.stamp === currentStamp) {
    storeLatestStepErrorCache(cache.entries, key, latestCached);
    return cloneStepError(latestCached.value);
  }
  return cloneStepError(
    await fetchLatestStepError(
      cache,
      key,
      scope,
      conversationId,
      workerHost,
      currentStamp,
    ),
  );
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

interface SpliceDbErrorsOptions {
  scope: string;
  workerHost?: ProviderSqliteWorkerHost;
  conversationId: string;
  request: AntigravityLogWindowRequest;
  window: AntigravityLogWindow;
  boundary?: AntigravityLogBoundary;
  summaryStepCount?: number;
  readLatestWindow: () => Promise<AntigravityLogWindow>;
}

type KnownLogWindow = Extract<AntigravityLogWindow, { status: "known" }>;

/** The page before a cursor that names an error only the DB recorded. */
async function windowBeforeDbError(
  options: SpliceDbErrorsOptions,
  messageId: string,
  window: KnownLogWindow,
): Promise<AntigravityLogWindow> {
  const { scope, conversationId, boundary, summaryStepCount } = options;
  const cursorStep = antigravityMessageStep(conversationId, messageId);
  if (
    cursorStep === undefined ||
    messageId !== antigravityStepMessageId(conversationId, cursorStep)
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
  const cursorMatch = await readAntigravityDbErrorSteps({
    workerHost: options.workerHost,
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
  const dbErrors = await readAntigravityDbErrorSteps({
    workerHost: options.workerHost,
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

/** The step of the last shown message that names one. */
function lastShownStep(
  conversationId: string,
  messages: readonly Message[],
): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const uuid = messages[i]?.uuid;
    const step =
      typeof uuid === "string"
        ? antigravityMessageStep(conversationId, uuid)
        : undefined;
    if (step !== undefined) return step;
  }
  return undefined;
}

/** Exclusive step ranges the window's log lacks and the DB may hold. */
function unloggedStepRanges(
  conversationId: string,
  request: AntigravityLogWindowRequest,
  window: KnownLogWindow,
  boundary: AntigravityLogBoundary | undefined,
  summaryStepCount: number | undefined,
): Array<[number, number]> {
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
    const shownStep = lastShownStep(conversationId, window.messages);
    if (cursorStep !== undefined && shownStep !== undefined) {
      const cappedEnd = boundary
        ? Math.min(cursorStep, boundary.step + 1)
        : cursorStep;
      if (cappedEnd > shownStep + 1) {
        ranges.push([shownStep, cappedEnd]);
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

  return ranges;
}

/**
 * Splice unlogged `step_type = 17` errors from `<id>.db` across a window's
 * step gaps (mid-conversation or behind a resumed owner's `boundary`) and past
 * `window.last.step` on cold reads reaching the end of the log, while avoiding
 * extra DB opens on normal contiguous logs.
 */
export async function spliceAntigravityDbErrors(
  options: SpliceDbErrorsOptions,
): Promise<AntigravityLogWindow> {
  const { scope, conversationId, request, window, boundary, summaryStepCount } =
    options;
  if (window.status !== "known") return window;

  if (request.kind === "before" && window.anchor === "missed")
    return windowBeforeDbError(options, request.messageId, window);

  if (request.kind === "head") return window;

  const ranges = unloggedStepRanges(
    conversationId,
    request,
    window,
    boundary,
    summaryStepCount,
  );
  if (ranges.length === 0) return window;

  const seen = new Set(window.messages.map((m) => m.uuid));
  const dbErrors = (
    await readAntigravityDbErrorSteps({
      workerHost: options.workerHost,
      scope,
      conversationId,
      ranges,
    })
  ).filter(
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
  let dbErrors: AntigravityDbErrorStep[];
  if (options?.requireTerminalStep) {
    const latest = await readAntigravityLatestStepError(scope, sessionId);
    dbErrors = latest && latest.step > afterStep ? [latest] : [];
  } else {
    dbErrors = await readAntigravityDbErrorSteps({
      scope,
      conversationId: sessionId,
      afterStep,
    });
  }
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
