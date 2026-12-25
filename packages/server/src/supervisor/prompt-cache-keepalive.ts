import { randomUUID } from "node:crypto";
import type { SessionLivenessSnapshot } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { PromptCacheRefreshResult } from "../sdk/providers/types.js";
import type { ProcessIdentity } from "./process-lifecycle-state.js";
import type { ProcessState } from "./types.js";

type PromptCacheKeepaliveLease = {
  getInactivityMs: () => number | null;
};

const PROMPT_CACHE_KEEPALIVE_RECHECK_MS = 30_000;

const PROMPT_CACHE_KEEPALIVE_MIN_DELAY_MS = 1_000;

function parseIsoMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** What a keepalive reads from the process whose cache it refreshes. */
export interface PromptCacheKeepaliveHost extends ProcessIdentity {
  readonly resolvedModel?: string;
  readonly state: ProcessState;
  readonly startedAt: Date;
  readonly queueDepth: number;
  readonly isProcessAlive: boolean | undefined;
  getLivenessSnapshot(now?: Date): SessionLivenessSnapshot;
}

export interface PromptCacheKeepaliveOptions {
  /** Absent when the provider cannot refresh its cache out of band. */
  refresh:
    | ((options: { sessionId: string }) => Promise<PromptCacheRefreshResult>)
    | undefined;
  isAutomationPaused: () => boolean;
  onRefreshed?: (sessionId: string) => void;
  /** Leases hold a process against idle reaping, so their end matters. */
  onRetentionChanged: () => void;
}

/**
 * Refreshes an idle session's provider prompt cache while someone holds a
 * lease on it. The one-shot timer exists only while a lease does.
 */
export class PromptCacheKeepalive {
  private leases = new Map<string, PromptCacheKeepaliveLease>();

  private timer: ReturnType<typeof setTimeout> | null = null;

  private inFlight = false;

  private refreshedAt: Date | null = null;
  private refreshedModel?: string;

  constructor(
    private readonly host: PromptCacheKeepaliveHost,
    private readonly options: PromptCacheKeepaliveOptions,
  ) {}

  get supported(): boolean {
    return this.options.refresh !== undefined;
  }

  get lastRefreshAt(): Date | null {
    return this.refreshedModel === this.host.resolvedModel
      ? this.refreshedAt
      : null;
  }

  get hasLease(): boolean {
    return this.leases.size > 0;
  }

  register(lease: PromptCacheKeepaliveLease): () => void {
    if (!this.options.refresh) {
      return () => {};
    }
    const leaseId = randomUUID();
    this.leases.set(leaseId, lease);
    this.schedule();
    return () => {
      this.leases.delete(leaseId);
      if (this.leases.size === 0) {
        this.clearTimer();
        this.options.onRetentionChanged();
      } else {
        this.schedule();
      }
    };
  }

  automationPauseChanged(): void {
    this.clearTimer();
    this.options.onRetentionChanged();
    if (!this.options.isAutomationPaused()) {
      this.schedule();
    }
  }

  schedule(): void {
    this.clearTimer();
    if (
      !this.options.refresh ||
      this.leases.size === 0 ||
      this.options.isAutomationPaused() ||
      this.host.state.type === "terminated"
    ) {
      return;
    }

    const inactivityMs = this.resolveInactivityMs();
    if (inactivityMs === null) {
      return;
    }

    const now = Date.now();
    const dueInMs = this.getDueInMs(now, inactivityMs);
    const timer = setTimeout(
      () => {
        this.timer = null;
        void this.run();
      },
      Math.max(PROMPT_CACHE_KEEPALIVE_MIN_DELAY_MS, dueInMs),
    );
    timer.unref?.();
    this.timer = timer;
  }

  clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private resolveInactivityMs(): number | null {
    let resolved: number | null = null;
    for (const lease of this.leases.values()) {
      const value = lease.getInactivityMs();
      if (value === null || !Number.isFinite(value) || value <= 0) {
        continue;
      }
      resolved = resolved === null ? value : Math.min(resolved, value);
    }
    return resolved;
  }

  private getDueInMs(now: number, inactivityMs: number): number {
    if (this.host.state.type !== "idle" || this.host.queueDepth > 0) {
      return PROMPT_CACHE_KEEPALIVE_RECHECK_MS;
    }
    if (this.host.isProcessAlive === false) {
      return PROMPT_CACHE_KEEPALIVE_RECHECK_MS;
    }

    const liveness = this.host.getLivenessSnapshot(new Date(now));
    if (liveness.derivedStatus !== "verified-idle") {
      return PROMPT_CACHE_KEEPALIVE_RECHECK_MS;
    }

    const candidates = [
      this.host.state.since.getTime(),
      this.lastRefreshAt?.getTime() ?? null,
      parseIsoMs(liveness.lastProviderMessageAt),
      parseIsoMs(liveness.lastRawProviderEventAt),
    ].filter((value): value is number => value !== null);
    const anchorMs =
      candidates.length > 0
        ? Math.max(...candidates)
        : this.host.startedAt.getTime();
    return Math.max(0, anchorMs + inactivityMs - now);
  }

  private async run(): Promise<void> {
    if (this.options.isAutomationPaused()) {
      this.clearTimer();
      return;
    }
    if (this.inFlight) {
      this.schedule();
      return;
    }
    const inactivityMs = this.resolveInactivityMs();
    if (
      !this.options.refresh ||
      inactivityMs === null ||
      this.leases.size === 0
    ) {
      return;
    }

    const now = Date.now();
    if (this.getDueInMs(now, inactivityMs) > 0) {
      this.schedule();
      return;
    }

    const log = getLogger();
    this.inFlight = true;
    try {
      const model = this.host.resolvedModel;
      const result = await this.options.refresh({
        sessionId: this.host.sessionId,
      });
      if (result.refreshed) {
        this.refreshedModel = model;
        this.refreshedAt = new Date();
        this.options.onRefreshed?.(this.host.sessionId);
        log.info(
          {
            event: "prompt_cache_keepalive_refreshed",
            sessionId: this.host.sessionId,
            processId: this.host.id,
            projectId: this.host.projectId,
            provider: this.host.provider,
            mode: result.mode,
            inactivityMinutes: Math.round(inactivityMs / 60_000),
            usage: result.usage,
          },
          `Prompt-cache keepalive refreshed: ${this.host.sessionId}`,
        );
      } else {
        log.warn(
          {
            event: "prompt_cache_keepalive_noop",
            sessionId: this.host.sessionId,
            processId: this.host.id,
            projectId: this.host.projectId,
            provider: this.host.provider,
            mode: result.mode,
            detail: result.detail,
          },
          `Prompt-cache keepalive did not refresh: ${this.host.sessionId}`,
        );
      }
    } catch (error) {
      log.warn(
        {
          event: "prompt_cache_keepalive_failed",
          sessionId: this.host.sessionId,
          processId: this.host.id,
          projectId: this.host.projectId,
          provider: this.host.provider,
          error: error instanceof Error ? error.message : String(error),
        },
        `Prompt-cache keepalive failed: ${this.host.sessionId}`,
      );
    } finally {
      this.inFlight = false;
      this.schedule();
    }
  }
}
