/**
 * Main-thread host for the dedicated provider-owned SQLite read worker.
 *
 * Provider databases (Antigravity summaries and conversations, Codex
 * `state_5.sqlite` / `thread_history_1.sqlite`, OpenCode `opencode.db`) live
 * wherever the provider placed them, often on NFS or another network mount.
 * Running read-only queries and their synchronous stat/realpath/lock calls on
 * a dedicated worker keeps blocking filesystem locks off the server's request
 * event loop while preserving single-snapshot invariants inside each request.
 *
 * Lifecycle mirrors `HighlightWorkerHost`: one lazy worker created outside
 * request-scoped `AsyncLocalStorage`, `unref()`d while idle, retired on the
 * process idle sweep, and terminated/replaced if a job stalls past `stallMs`.
 */

import { Worker } from "node:worker_threads";
import { runOutsideRequestContext } from "../lib/outsideRequestContext.js";
import { registerIdleSweep } from "../lib/processIdleSweep.js";
import { getLogger } from "../logging/logger.js";
import type { SqliteValue } from "./sqlite.js";

const DEFAULT_IDLE_MS = 5 * 60 * 1000;
/** Longest one provider DB query may block before the worker is recycled. */
const DEFAULT_STALL_MS = 15 * 1000;

const WORKER_URL = new URL("./provider-sqlite-worker.mjs", import.meta.url);

export class ProviderSqliteWorkerError extends Error {
  override name = "ProviderSqliteWorkerError";
  readonly code?: string;

  constructor(message: string, code?: string) {
    super(message);
    if (code !== undefined) this.code = code;
  }
}

export interface ProviderSqliteQueryRequest {
  op: "query";
  path: string;
  sql: string;
  params?: readonly SqliteValue[];
  mode: "get" | "all";
  verifyPath?: string;
  keepOpen?: boolean;
}

export interface ProviderSqliteBatchStep {
  sql: string;
  params?: readonly SqliteValue[];
  mode: "get" | "all";
}

export interface ProviderSqliteBatchQueryRequest {
  op: "batchQuery";
  path: string;
  steps: readonly ProviderSqliteBatchStep[];
  transactional?: boolean;
  keepOpen?: boolean;
}

export interface ProviderSqliteAntigravityReadRowRequest {
  op: "antigravity.readRow";
  databasePath: string;
  conversationId: string;
  keepOpen?: boolean;
}

export interface ProviderSqliteAntigravityReadAllRowsRequest {
  op: "antigravity.readAllRows";
  databasePath: string;
  limit: number;
  keepOpen?: boolean;
}

export interface ProviderSqliteAntigravityRelationshipRequest {
  op: "antigravity.readRelationshipSnapshot";
  databasePath: string;
  parentIds: readonly string[];
  relatedIds?: readonly string[];
  limits?: {
    maxSeeds?: number;
    maxDepth?: number;
    maxRows?: number;
    maxScanRows?: number;
  };
  expectedScopeDir?: {
    directory: string;
    scope: string;
  };
  keepOpen?: boolean;
}

export interface AntigravityActiveChildrenOptions {
  limit?: number;
  maxScanRows?: number;
  afterRowId?: number;
  knownCompletedVersion?: string;
}

type AntigravityTrackerRequest = { databasePath: string } & (
  | { op: "antigravity.supportsRootSettlement" }
  | { op: "antigravity.readChildStatuses"; childIds: readonly string[] }
  | {
      op: "antigravity.readActiveDirectChildren";
      parentId: string;
      options: AntigravityActiveChildrenOptions;
    }
);

type AntigravityErrorRequest = { scope: string; conversationId: string } & (
  | { op: "antigravity.latestError" }
  | {
      op: "antigravity.errorRanges";
      ranges: readonly (readonly [number, number])[];
      limit: number;
    }
);

export type ProviderSqliteRequest =
  | AntigravityTrackerRequest
  | AntigravityErrorRequest
  | ProviderSqliteQueryRequest
  | ProviderSqliteBatchQueryRequest
  | ProviderSqliteAntigravityReadRowRequest
  | ProviderSqliteAntigravityReadAllRowsRequest
  | ProviderSqliteAntigravityRelationshipRequest;

export interface ProviderSqliteQueryResult<T = unknown> {
  unavailable: boolean;
  value?: T;
  source?: string;
  stamp?: string;
}

export interface ProviderSqliteBatchQueryResult {
  unavailable: boolean;
  results?: unknown[];
  stamp?: string;
}

export interface ProviderSqliteWorkerHostOptions {
  idleMs?: number;
  stallMs?: number;
  workerUrl?: URL;
}

export interface ProviderSqliteWorkerStats {
  live: boolean;
  pendingJobs: number;
  completedJobs: number;
  workersStarted: number;
  workersRetired: number;
  workersFailed: number;
}

interface QueuedJob {
  id: number;
  request: ProviderSqliteRequest | { op: "closePath"; path: string };
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  job: QueuedJob | null;
  stallTimer: NodeJS.Timeout | null;
}

interface WorkerReply {
  id: number;
  ok: boolean;
  result?: unknown;
  error?: { message: string; code?: string };
}

export class ProviderSqliteWorkerHost {
  private readonly idleMs: number;
  private readonly stallMs: number;
  private readonly workerUrl: URL;
  private current: WorkerSlot | null = null;
  private readonly queue: QueuedJob[] = [];
  private unregisterIdleSweep: (() => void) | null = null;
  private lastActivityAt = 0;
  private nextJobId = 1;
  private completedJobs = 0;
  private workersStarted = 0;
  private workersRetired = 0;
  private workersFailed = 0;

  constructor(options: ProviderSqliteWorkerHostOptions = {}) {
    this.idleMs = options.idleMs ?? DEFAULT_IDLE_MS;
    this.stallMs = options.stallMs ?? DEFAULT_STALL_MS;
    this.workerUrl = options.workerUrl ?? WORKER_URL;
  }

  run<T>(request: ProviderSqliteRequest): Promise<T> {
    this.lastActivityAt = Date.now();
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        id: this.nextJobId++,
        request,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      this.dispatch();
    });
  }

  /**
   * Release any cached read-only handle for `path` inside the worker.
   * No-op if the worker has not been started.
   */
  closePath(path: string): Promise<void> {
    if (!this.current && this.queue.length === 0) return Promise.resolve();
    this.lastActivityAt = Date.now();
    return new Promise<void>((resolve) => {
      this.queue.push({
        id: this.nextJobId++,
        request: { op: "closePath", path },
        resolve: () => resolve(),
        reject: () => resolve(),
      });
      this.dispatch();
    });
  }

  getStats(): ProviderSqliteWorkerStats {
    return {
      live: this.current !== null,
      pendingJobs: this.queue.length + (this.current?.job ? 1 : 0),
      completedJobs: this.completedJobs,
      workersStarted: this.workersStarted,
      workersRetired: this.workersRetired,
      workersFailed: this.workersFailed,
    };
  }

  async close(): Promise<void> {
    const slot = this.current;
    const error = new ProviderSqliteWorkerError(
      "Provider SQLite worker closed",
    );
    this.rejectQueue(error);
    if (!slot) return;
    this.setCurrent(null);
    this.clearStallTimer(slot);
    slot.job?.reject(error);
    slot.job = null;
    await slot.worker.terminate();
  }

  private dispatch(): void {
    if (this.queue.length === 0) return;
    const slot = this.current ?? this.spawn();
    if (slot.job) return;
    const job = this.queue.shift() as QueuedJob;
    slot.job = job;
    slot.stallTimer = setTimeout(() => {
      slot.stallTimer = null;
      this.onFailure(
        slot,
        new ProviderSqliteWorkerError("Provider SQLite worker stalled"),
      );
    }, this.stallMs);
    slot.stallTimer.unref();
    slot.worker.ref();
    slot.worker.postMessage({ id: job.id, ...job.request });
  }

  private spawn(): WorkerSlot {
    const worker = runOutsideRequestContext(
      () => new Worker(this.workerUrl, { execArgv: [] }),
    );
    worker.unref();
    const slot: WorkerSlot = {
      worker,
      job: null,
      stallTimer: null,
    };
    this.setCurrent(slot);
    this.workersStarted += 1;

    worker.on("message", (reply: WorkerReply) => this.onMessage(slot, reply));
    worker.on("error", (error: Error) => this.onFailure(slot, error));
    worker.on("exit", (code: number) => {
      if (this.current === slot) {
        this.onFailure(
          slot,
          new ProviderSqliteWorkerError(
            `Provider SQLite worker exited unexpectedly (code ${code})`,
          ),
        );
      }
    });
    return slot;
  }

  private onMessage(slot: WorkerSlot, reply: WorkerReply): void {
    if (this.current !== slot) return;
    const job = slot.job;
    if (!job || job.id !== reply.id) return;
    slot.job = null;
    this.clearStallTimer(slot);
    slot.worker.unref();
    this.completedJobs += 1;
    this.lastActivityAt = Date.now();

    if (reply.ok) {
      job.resolve(reply.result);
    } else {
      const err = new ProviderSqliteWorkerError(
        reply.error?.message ?? "Provider SQLite worker query failed",
        reply.error?.code,
      );
      job.reject(err);
    }
    this.dispatch();
  }

  private onFailure(slot: WorkerSlot, error: Error): void {
    if (this.current !== slot) return;
    this.setCurrent(null);
    this.clearStallTimer(slot);
    this.workersFailed += 1;
    const job = slot.job;
    slot.job = null;
    getLogger().warn(
      { err: error, pendingJobs: this.queue.length },
      "Provider SQLite worker failed; terminating and recycling",
    );
    void slot.worker.terminate();
    job?.reject(
      error instanceof ProviderSqliteWorkerError
        ? error
        : new ProviderSqliteWorkerError(error.message),
    );
    this.dispatch();
  }

  private retireIdle(): void {
    const slot = this.current;
    if (!slot || slot.job || this.queue.length > 0) return;
    if (Date.now() - this.lastActivityAt < this.idleMs) return;
    this.setCurrent(null);
    this.clearStallTimer(slot);
    this.workersRetired += 1;
    void slot.worker.terminate();
  }

  private setCurrent(slot: WorkerSlot | null): void {
    this.current = slot;
    if (slot && !this.unregisterIdleSweep) {
      this.unregisterIdleSweep = registerIdleSweep(() => this.retireIdle());
    } else if (!slot && this.unregisterIdleSweep) {
      this.unregisterIdleSweep();
      this.unregisterIdleSweep = null;
    }
  }

  private clearStallTimer(slot: WorkerSlot): void {
    if (slot.stallTimer) {
      clearTimeout(slot.stallTimer);
      slot.stallTimer = null;
    }
  }

  private rejectQueue(error: Error): void {
    while (this.queue.length > 0) {
      const job = this.queue.shift();
      job?.reject(error);
    }
  }
}

let sharedWorkerHost: ProviderSqliteWorkerHost | null = null;

export function getProviderSqliteWorker(): ProviderSqliteWorkerHost {
  sharedWorkerHost ??= new ProviderSqliteWorkerHost();
  return sharedWorkerHost;
}

export async function closeProviderSqliteWorker(): Promise<void> {
  const host = sharedWorkerHost;
  sharedWorkerHost = null;
  if (host) await host.close();
}
