import type { UrlProjectId } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { ISessionReader } from "../sessions/types.js";
import type { SessionSummary } from "../supervisor/types.js";

type SessionIndexWarmupJobStatus = "running" | "completed" | "failed";

interface SessionIndexWarmupJobSnapshot {
  key: string;
  status: SessionIndexWarmupJobStatus;
  scopeKey: string;
  validationKey: string;
  sessionDir: string;
  projectId: UrlProjectId;
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  elapsedMs: number;
  totalFiles: number;
  completedFiles: number;
  cacheHits: number;
  cacheMisses: number;
  cacheMissBytes: number;
  parsedBytes: number;
  parseCalls: number;
  activeParses: number;
  queuedParses: number;
  coalescedParses: number;
  lastSessionId?: string;
  lastFilePath?: string;
  error?: string;
}

export interface SessionIndexWarmupStatusSnapshot {
  summaryParseConcurrency: number;
  activeParses: number;
  queuedParses: number;
  activeJobs: SessionIndexWarmupJobSnapshot[];
  recentJobs: SessionIndexWarmupJobSnapshot[];
}

interface SessionIndexWarmupJobState {
  key: string;
  status: SessionIndexWarmupJobStatus;
  scopeKey: string;
  validationKey: string;
  sessionDir: string;
  projectId: UrlProjectId;
  startedAtMs: number;
  updatedAtMs: number;
  completedAtMs?: number;
  lastLoggedAtMs: number;
  totalFiles: number;
  completedFiles: number;
  cacheHits: number;
  cacheMisses: number;
  cacheMissBytes: number;
  parsedBytes: number;
  parseCalls: number;
  activeParses: number;
  queuedParses: number;
  coalescedParses: number;
  lastSessionId?: string;
  lastFilePath?: string;
  error?: string;
}

interface SummaryParseTask {
  key: string;
  jobKey: string;
  sessionId: string;
  filePath: string;
  size: number;
  run: () => Promise<SessionSummary | null>;
  resolve: (summary: SessionSummary | null) => void;
  reject: (error: unknown) => void;
}

/** The bounded summary parse queue and the warmup jobs that report on it. */
export class SessionIndexWarmup {
  private inFlightSummaryParses: Map<string, Promise<SessionSummary | null>> =
    new Map();
  private summaryParseQueue: SummaryParseTask[] = [];
  private activeSummaryParses = 0;
  private warmupJobs: Map<string, SessionIndexWarmupJobState> = new Map();
  private recentWarmupJobs: SessionIndexWarmupJobSnapshot[] = [];
  private warmupProgressTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly summaryParseConcurrency: number,
    private readonly warmupProgressLogIntervalMs: number,
  ) {}

  private snapshotWarmupJob(
    job: SessionIndexWarmupJobState,
    now = Date.now(),
  ): SessionIndexWarmupJobSnapshot {
    return {
      key: job.key,
      status: job.status,
      scopeKey: job.scopeKey,
      validationKey: job.validationKey,
      sessionDir: job.sessionDir,
      projectId: job.projectId,
      startedAt: new Date(job.startedAtMs).toISOString(),
      updatedAt: new Date(job.updatedAtMs).toISOString(),
      ...(job.completedAtMs
        ? { completedAt: new Date(job.completedAtMs).toISOString() }
        : {}),
      elapsedMs: now - job.startedAtMs,
      totalFiles: job.totalFiles,
      completedFiles: job.completedFiles,
      cacheHits: job.cacheHits,
      cacheMisses: job.cacheMisses,
      cacheMissBytes: job.cacheMissBytes,
      parsedBytes: job.parsedBytes,
      parseCalls: job.parseCalls,
      activeParses: job.activeParses,
      queuedParses: job.queuedParses,
      coalescedParses: job.coalescedParses,
      ...(job.lastSessionId ? { lastSessionId: job.lastSessionId } : {}),
      ...(job.lastFilePath ? { lastFilePath: job.lastFilePath } : {}),
      ...(job.error ? { error: job.error } : {}),
    };
  }

  startWarmupJob(args: {
    scopeKey: string;
    validationKey: string;
    sessionDir: string;
    projectId: UrlProjectId;
  }): SessionIndexWarmupJobState {
    const now = Date.now();
    const existing = this.warmupJobs.get(args.validationKey);
    if (existing && existing.status === "running") {
      existing.updatedAtMs = now;
      return existing;
    }

    const job: SessionIndexWarmupJobState = {
      key: args.validationKey,
      status: "running",
      scopeKey: args.scopeKey,
      validationKey: args.validationKey,
      sessionDir: args.sessionDir,
      projectId: args.projectId,
      startedAtMs: now,
      updatedAtMs: now,
      lastLoggedAtMs: 0,
      totalFiles: 0,
      completedFiles: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheMissBytes: 0,
      parsedBytes: 0,
      parseCalls: 0,
      activeParses: 0,
      queuedParses: 0,
      coalescedParses: 0,
    };
    this.warmupJobs.set(job.key, job);
    this.ensureWarmupProgressTimer();
    this.logWarmupProgress(job, "start", true);
    return job;
  }

  updateWarmupJob(
    jobKey: string,
    update: (job: SessionIndexWarmupJobState, now: number) => void,
  ): void {
    const job = this.warmupJobs.get(jobKey);
    if (job?.status !== "running") return;
    const now = Date.now();
    update(job, now);
    job.updatedAtMs = now;
  }

  completeWarmupJob(jobKey: string): void {
    const job = this.warmupJobs.get(jobKey);
    if (job?.status !== "running") return;
    const now = Date.now();
    job.status = "completed";
    job.completedAtMs = now;
    job.updatedAtMs = now;
    this.logWarmupProgress(job, "complete", true);
    this.rememberCompletedWarmupJob(job, now);
  }

  failWarmupJob(jobKey: string, error: unknown): void {
    const job = this.warmupJobs.get(jobKey);
    if (job?.status !== "running") return;
    const now = Date.now();
    job.status = "failed";
    job.error = error instanceof Error ? error.message : String(error);
    job.completedAtMs = now;
    job.updatedAtMs = now;
    this.logWarmupProgress(job, "failed", true);
    this.rememberCompletedWarmupJob(job, now);
  }

  private rememberCompletedWarmupJob(
    job: SessionIndexWarmupJobState,
    now: number,
  ): void {
    this.warmupJobs.delete(job.key);
    this.recentWarmupJobs.unshift(this.snapshotWarmupJob(job, now));
    this.recentWarmupJobs = this.recentWarmupJobs.slice(0, 20);
    if (this.warmupJobs.size === 0) {
      this.stopWarmupProgressTimer();
    }
  }

  private ensureWarmupProgressTimer(): void {
    if (this.warmupProgressTimer) return;
    this.warmupProgressTimer = setInterval(() => {
      const now = Date.now();
      for (const job of this.warmupJobs.values()) {
        this.logWarmupProgress(job, "progress", false, now);
      }
      if (this.warmupJobs.size === 0) {
        this.stopWarmupProgressTimer();
      }
    }, this.warmupProgressLogIntervalMs);
    this.warmupProgressTimer.unref?.();
  }

  stopWarmupProgressTimer(): void {
    if (!this.warmupProgressTimer) return;
    clearInterval(this.warmupProgressTimer);
    this.warmupProgressTimer = null;
  }

  private logWarmupProgress(
    job: SessionIndexWarmupJobState,
    phase: "start" | "progress" | "complete" | "failed",
    force: boolean,
    now = Date.now(),
  ): void {
    if (!force && now - job.lastLoggedAtMs < this.warmupProgressLogIntervalMs) {
      return;
    }
    job.lastLoggedAtMs = now;
    getLogger().info(
      {
        event: "session_index_warmup_progress",
        phase,
        summaryParseConcurrency: this.summaryParseConcurrency,
        globalActiveParses: this.activeSummaryParses,
        globalQueuedParses: this.summaryParseQueue.length,
        ...this.snapshotWarmupJob(job, now),
      },
      "SESSION_INDEX: warmup progress",
    );
  }

  enqueueSummaryParse(args: {
    sessionDir: string;
    projectId: UrlProjectId;
    reader: ISessionReader;
    scopeKey: string;
    validationKey: string;
    sessionId: string;
    filePath: string;
    size: number;
    mtime: number;
  }): Promise<SessionSummary | null> {
    const parseKey = `${args.scopeKey}::${args.sessionId}::${args.mtime}::${args.size}`;
    const existing = this.inFlightSummaryParses.get(parseKey);
    if (existing !== undefined) {
      this.updateWarmupJob(args.validationKey, (job) => {
        job.coalescedParses += 1;
        job.lastSessionId = args.sessionId;
        job.lastFilePath = args.filePath;
      });
      return existing.then((summary) => {
        this.updateWarmupJob(args.validationKey, (job) => {
          job.completedFiles += 1;
          job.parsedBytes += args.size;
          job.lastSessionId = args.sessionId;
          job.lastFilePath = args.filePath;
        });
        return summary;
      });
    }

    const promise = new Promise<SessionSummary | null>((resolve, reject) => {
      const task: SummaryParseTask = {
        key: parseKey,
        jobKey: args.validationKey,
        sessionId: args.sessionId,
        filePath: args.filePath,
        size: args.size,
        run: () =>
          args.reader.getSessionSummary(args.sessionId, args.projectId),
        resolve,
        reject,
      };
      this.summaryParseQueue.push(task);
      this.updateWarmupJob(args.validationKey, (job) => {
        job.queuedParses += 1;
        job.lastSessionId = args.sessionId;
        job.lastFilePath = args.filePath;
      });
      this.drainSummaryParseQueue();
    });
    this.inFlightSummaryParses.set(parseKey, promise);
    promise.then(
      () => {
        if (this.inFlightSummaryParses.get(parseKey) === promise) {
          this.inFlightSummaryParses.delete(parseKey);
        }
      },
      () => {
        if (this.inFlightSummaryParses.get(parseKey) === promise) {
          this.inFlightSummaryParses.delete(parseKey);
        }
      },
    );
    return promise;
  }

  private drainSummaryParseQueue(): void {
    while (
      this.activeSummaryParses < this.summaryParseConcurrency &&
      this.summaryParseQueue.length > 0
    ) {
      const task = this.summaryParseQueue.shift();
      if (!task) return;
      this.activeSummaryParses += 1;
      this.updateWarmupJob(task.jobKey, (job) => {
        job.queuedParses = Math.max(0, job.queuedParses - 1);
        job.activeParses += 1;
        job.parseCalls += 1;
        job.lastSessionId = task.sessionId;
        job.lastFilePath = task.filePath;
      });

      void (async () => {
        try {
          const summary = await task.run();
          this.updateWarmupJob(task.jobKey, (job) => {
            job.completedFiles += 1;
            job.parsedBytes += task.size;
            job.lastSessionId = task.sessionId;
            job.lastFilePath = task.filePath;
          });
          task.resolve(summary);
        } catch (error) {
          this.failWarmupJob(task.jobKey, error);
          task.reject(error);
        } finally {
          this.activeSummaryParses = Math.max(0, this.activeSummaryParses - 1);
          this.updateWarmupJob(task.jobKey, (job) => {
            job.activeParses = Math.max(0, job.activeParses - 1);
          });
          this.drainSummaryParseQueue();
        }
      })();
    }
  }

  getWarmupStatus(): SessionIndexWarmupStatusSnapshot {
    const now = Date.now();
    return {
      summaryParseConcurrency: this.summaryParseConcurrency,
      activeParses: this.activeSummaryParses,
      queuedParses: this.summaryParseQueue.length,
      activeJobs: Array.from(this.warmupJobs.values()).map((job) =>
        this.snapshotWarmupJob(job, now),
      ),
      recentJobs: this.recentWarmupJobs,
    };
  }
}
