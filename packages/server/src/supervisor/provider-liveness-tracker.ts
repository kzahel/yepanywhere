import type {
  ProviderName,
  SessionLivenessSnapshot,
} from "@yep-anywhere/shared";
import type {
  ProviderActivitySnapshot,
  ProviderLivenessProbeResult,
  ProviderRetentionRead,
  ProviderRetentionSnapshot,
  SDKMessage,
} from "../sdk/types.js";
import {
  buildSessionLivenessSnapshot,
  type LivenessProbeResult,
  type LivenessProcessState,
} from "./liveness.js";
import type { ProcessLifecycleState } from "./process-lifecycle-state.js";
import { isProviderContentMessage } from "./provider-message-classification.js";

export interface ProviderLivenessOptions {
  /** Actively query provider/session status when passive evidence is stale. */
  probeLivenessFn?: () => Promise<ProviderLivenessProbeResult>;
  /** Passive raw provider/app-server event cadence, when available. */
  getProviderActivityFn?: () => ProviderActivitySnapshot;
  /** Provider-owned work that should retain an otherwise idle process. */
  getProviderRetentionFn?: ProviderRetentionRead;
}

/** What a liveness snapshot reads from its process. */
export interface ProviderLivenessHost {
  readonly provider: ProviderName;
  readonly startedAt: Date;
  readonly isProcessAlive: boolean | undefined;
  readonly queueDepth: number;
  getProviderRetentionSnapshot(): ProviderRetentionSnapshot;
}

/**
 * Evidence that a provider is progressing: when it last spoke, what it says
 * it still retains, and the result of asking it directly.
 */
export class ProviderLivenessTracker {
  /** Timestamp of last SDK message received (for staleness detection) */
  private _lastMessageTime: Date;

  /** Timestamp of last real provider/SDK message; null until one arrives. */
  private _lastProviderMessageTime: Date | null;

  /** Last provider content receipt, excluding command/configuration telemetry. */
  private _lastProviderContentTime: Date | null = null;

  private _lastLivenessProbe: LivenessProbeResult | null = null;

  private _livenessProbeInFlight: Promise<LivenessProbeResult | null> | null =
    null;

  /** Starts at what the adopted provider retains, so its release is a flip. */
  private lastPublishedProviderRetained: boolean;

  constructor(
    private readonly host: ProviderLivenessHost,
    private readonly lifecycle: ProcessLifecycleState,
    private readonly deferredQueueDepth: () => number,
    private readonly options: ProviderLivenessOptions,
  ) {
    this.lastPublishedProviderRetained = this.readProviderRetention({
      reconcile: false,
    }).retained;
    this._lastMessageTime = new Date();
    this._lastProviderMessageTime = null;
  }

  get lastMessageTime(): Date {
    return this._lastMessageTime;
  }

  get lastProviderMessageTime(): Date | null {
    return this._lastProviderMessageTime;
  }

  get lastProviderContentTime(): Date | null {
    return this._lastProviderContentTime;
  }

  get canProbe(): boolean {
    return this.options.probeLivenessFn !== undefined;
  }

  get lastProbe(): LivenessProbeResult | null {
    return this._lastLivenessProbe;
  }

  noteProviderMessage(message: SDKMessage, receivedAt: Date): void {
    this._lastMessageTime = receivedAt;
    this._lastProviderMessageTime = receivedAt;
    if (isProviderContentMessage(message)) {
      this._lastProviderContentTime = receivedAt;
    }
  }

  readProviderRetention(
    ...read: Parameters<ProviderRetentionRead>
  ): ProviderRetentionSnapshot {
    return (
      this.options.getProviderRetentionFn?.(...read) ?? {
        retained: false,
        reasons: [],
      }
    );
  }

  /** Publish a changed retention snapshot; returns whether `retained` flipped. */
  publishRetentionChange(): boolean {
    this.lifecycle.emit({ type: "liveness-update" });
    const retained = this.host.getProviderRetentionSnapshot().retained;
    if (retained === this.lastPublishedProviderRetained) return false;
    this.lastPublishedProviderRetained = retained;
    return true;
  }

  getLivenessSnapshot(now = new Date()): SessionLivenessSnapshot {
    const providerActivity = this.options.getProviderActivityFn?.();
    const providerRetention = this.host.getProviderRetentionSnapshot();
    return buildSessionLivenessSnapshot({
      provider: this.host.provider,
      state: this.toLivenessState(),
      startedAt: this.host.startedAt,
      lastStateChangeAt: this.lifecycle.lastStateChangeTime,
      lastProviderMessageAt: this._lastProviderMessageTime,
      lastRawProviderEventAt: providerActivity?.lastRawProviderEventAt ?? null,
      lastRawProviderEventSource:
        providerActivity?.lastRawProviderEventSource ?? null,
      lastLivenessProbe: this._lastLivenessProbe,
      processAlive: this.host.isProcessAlive,
      providerRetention,
      lastWakeReason: this.lifecycle.lastWakeReason,
      queueDepth: this.host.queueDepth,
      deferredQueueDepth: this.deferredQueueDepth(),
      now,
    });
  }

  async probeLiveness(): Promise<LivenessProbeResult | null> {
    if (!this.options.probeLivenessFn) {
      return null;
    }
    if (this._livenessProbeInFlight !== null) {
      return await this._livenessProbeInFlight;
    }

    this._livenessProbeInFlight = this.runLivenessProbe();
    try {
      return await this._livenessProbeInFlight;
    } finally {
      this._livenessProbeInFlight = null;
    }
  }

  private async runLivenessProbe(): Promise<LivenessProbeResult> {
    const checkedAt = new Date();
    let result: ProviderLivenessProbeResult;
    try {
      if (!this.options.probeLivenessFn) {
        result = {
          status: "unavailable",
          source: "process",
          detail: "No provider liveness probe is available",
          checkedAt,
        };
      } else {
        result = await this.options.probeLivenessFn();
      }
    } catch (error) {
      result = {
        status: "error",
        source: `${this.host.provider}:probe`,
        detail: error instanceof Error ? error.message : String(error),
        checkedAt,
      };
    }

    const record: LivenessProbeResult = {
      checkedAt: result.checkedAt ?? checkedAt,
      status: result.status,
      source: result.source,
      ...(result.detail ? { detail: result.detail } : {}),
    };
    this._lastLivenessProbe = record;
    this.lifecycle.emit({ type: "liveness-update" });
    return record;
  }

  private toLivenessState(): LivenessProcessState {
    switch (this.lifecycle.state.type) {
      case "waiting-input":
        return { type: "waiting-input" };
      case "terminated":
        return { type: "terminated", reason: this.lifecycle.state.reason };
      default:
        return this.lifecycle.state;
    }
  }
}
