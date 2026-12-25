import {
  DEFAULT_RECAP_AFTER_SECONDS,
  HELPER_SIDE_MODEL_CHEAPEST,
  normalizeRecapAfterSeconds,
  type RecapMode,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { AgentProvider } from "../sdk/providers/types.js";
import type { SDKMessage } from "../sdk/types.js";
import {
  getSystemMessageText,
  isAwaySummaryMessage,
  messageTimestampMs,
} from "../sessions/recap-overlays.js";
import { composeSeenNeedle } from "./composeTimeAnchor.js";
import type {
  ProcessIdentity,
  ProcessLifecycleState,
} from "./process-lifecycle-state.js";
import type { ProcessLiveTranscript } from "./process-live-transcript.js";
import { recapSideModelOptions } from "./recap-side-model.js";
import type { ProcessEvent } from "./types.js";

type RecapRequestResult = Extract<
  ProcessEvent,
  { type: "recap-result" }
>["result"];

type RecentAssistantRecapEntry = {
  completedAtMs: number;
  text: string;
};

type NativeRecapRecord = {
  receivedAtMs: number;
  text: string;
  message: SDKMessage;
};

type PendingRecapRequest = {
  provider: AgentProvider;
  sinceMs: number | null;
};

export interface ProcessRecapOptions {
  /** Deprecated compatibility flag; prefer recapMode. */
  recapsEnabled?: boolean;
  /** How this process should answer away-recap requests. */
  recapMode?: RecapMode;
  /** Browser-away duration before YA asks this process for a recap. */
  recapAfterSeconds?: number;
  /** Session-level helper side model for simulated helper features. */
  helperSideModel?: string;
}

/** The session a recap describes, and the model it can borrow. */
type RecapSession = ProcessIdentity &
  Parameters<typeof recapSideModelOptions>[1];

/**
 * Away recaps for one process: the recent assistant text they summarize, the
 * provider's own recaps, and at most one generated recap at a time. See
 * topics/recaps.md.
 */
export class ProcessRecaps {
  /**
   * Rolling buffer of recent assistant text turns used as context for
   * server-synthesized recaps. See topics/recaps.md. We capture text here
   * rather than reading the JSONL because the recap path is hot and the
   * buffer is bounded; older entries are dropped as new ones arrive.
   */
  private recentAssistantRecapEntries: RecentAssistantRecapEntry[] = [];

  private static readonly RECENT_TEXT_MAX_ENTRIES = 15;

  private static readonly RECENT_TEXT_MAX_CHARS_PER_ENTRY = 1500;

  /**
   * Guard against overlapping recap requests for the same process; the
   * route handler short-circuits when a generation is already in flight.
   */
  private recapInFlight = false;

  private pendingRecapRequest: PendingRecapRequest | null = null;

  private recapPausedUntilUserTurn = false;

  private lastNativeRecap: NativeRecapRecord | null = null;

  private nativeRecapWaiters = new Set<() => void>();

  private _recapMode: RecapMode;

  private _recapAfterSeconds: number;

  private _helperSideModel: string;

  constructor(
    private readonly session: RecapSession,
    private readonly lifecycle: ProcessLifecycleState,
    private readonly transcript: ProcessLiveTranscript,
    /** How long a provider's own recap may still win over a generated one. */
    private readonly nativeFallbackGraceMs: number,
    options: ProcessRecapOptions,
  ) {
    this._recapMode =
      options.recapMode ?? (options.recapsEnabled ? "side-session" : "off");
    this._recapAfterSeconds = normalizeRecapAfterSeconds(
      options.recapAfterSeconds ?? DEFAULT_RECAP_AFTER_SECONDS,
    );
    this._helperSideModel =
      options.helperSideModel ?? HELPER_SIDE_MODEL_CHEAPEST;
  }

  get recapMode(): RecapMode {
    return this._recapMode;
  }

  get recapAfterSeconds(): number {
    return this._recapAfterSeconds;
  }

  get helperSideModel(): string {
    return this._helperSideModel;
  }

  get isPausedUntilUserTurn(): boolean {
    return this.recapPausedUntilUserTurn;
  }

  setRecapConfig(config: {
    recapMode?: RecapMode;
    recapAfterSeconds?: number;
    helperSideModel?: string;
  }): void {
    if (config.recapMode !== undefined) {
      this._recapMode = config.recapMode;
    }
    if (config.recapAfterSeconds !== undefined) {
      this._recapAfterSeconds = normalizeRecapAfterSeconds(
        config.recapAfterSeconds,
      );
    }
    if (config.helperSideModel !== undefined) {
      this._helperSideModel =
        config.helperSideModel || HELPER_SIDE_MODEL_CHEAPEST;
    }
  }

  pauseRecapsUntilUserTurn(): void {
    this.recapPausedUntilUserTurn = true;
    this.pendingRecapRequest = null;
  }

  resumeRecapsAfterUserTurn(): void {
    this.recapPausedUntilUserTurn = false;
  }

  /**
   * Push the text of a completed assistant turn into the recap buffer.
   * Per-entry length is capped so a long single turn does not dominate the
   * buffer; total entries are bounded by RECENT_TEXT_MAX_ENTRIES. See
   * topics/recaps.md.
   */
  pushRecentAssistantText(text: string, completedAtMs: number): void {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    const capped =
      trimmed.length > ProcessRecaps.RECENT_TEXT_MAX_CHARS_PER_ENTRY
        ? `${trimmed.slice(0, ProcessRecaps.RECENT_TEXT_MAX_CHARS_PER_ENTRY)} …[truncated]`
        : trimmed;
    this.recentAssistantRecapEntries.push({ completedAtMs, text: capped });
    while (
      this.recentAssistantRecapEntries.length >
      ProcessRecaps.RECENT_TEXT_MAX_ENTRIES
    ) {
      this.recentAssistantRecapEntries.shift();
    }
  }

  /**
   * Snapshot of recent assistant text used as context for a recap.
   */
  getRecentAssistantText(sinceMs?: number | null): string[] {
    return this.recentAssistantRecapEntries
      .filter(
        (entry) =>
          sinceMs === null ||
          sinceMs === undefined ||
          entry.completedAtMs > sinceMs,
      )
      .map((entry) => entry.text);
  }

  /**
   * Needle of the latest assistant output a watching client had seen:
   * the in-flight streaming text when a turn is underway, else the tail
   * of the last completed assistant turn. Visible text only — providers
   * strip prior-turn thinking from real context, so a thinking quote
   * could anchor nothing (topics/compose-time-context-anchors.md).
   */
  lastSeenAssistantHead(): string | undefined {
    if (this.transcript.streamingText.trim()) {
      return composeSeenNeedle(this.transcript.streamingText) ?? undefined;
    }
    const lastCompleted = this.recentAssistantRecapEntries
      .at(-1)
      ?.text.replace(/ …\[truncated\]$/, "");
    if (!lastCompleted) return undefined;
    return composeSeenNeedle(lastCompleted) ?? undefined;
  }

  recordNativeRecap(message: SDKMessage, receivedAt: Date): void {
    if (!isAwaySummaryMessage(message) || message.isSynthetic === true) {
      return;
    }
    const text = getSystemMessageText(message).trim();
    if (!text) {
      return;
    }
    this.lastNativeRecap = {
      receivedAtMs: messageTimestampMs(message) ?? receivedAt.getTime(),
      text,
      message,
    };
    for (const waiter of this.nativeRecapWaiters) {
      waiter();
    }
  }

  getNativeRecapSince(sinceMs?: number | null): NativeRecapRecord | null {
    if (!this.lastNativeRecap) {
      return null;
    }
    if (
      sinceMs !== null &&
      sinceMs !== undefined &&
      this.lastNativeRecap.receivedAtMs <= sinceMs
    ) {
      return null;
    }
    return this.lastNativeRecap;
  }

  waitForNativeRecapSince(
    sinceMs: number | null,
    timeoutMs: number,
  ): Promise<NativeRecapRecord | null> {
    const existing = this.getNativeRecapSince(sinceMs);
    if (existing || timeoutMs <= 0) {
      return Promise.resolve(existing);
    }

    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      let onNativeRecap: () => void;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        this.nativeRecapWaiters.delete(onNativeRecap);
      };
      onNativeRecap = () => {
        const recap = this.getNativeRecapSince(sinceMs);
        if (!recap) {
          return;
        }
        cleanup();
        resolve(recap);
      };

      timer = setTimeout(() => {
        cleanup();
        resolve(null);
      }, timeoutMs);
      timer.unref?.();
      this.nativeRecapWaiters.add(onNativeRecap);
    });
  }

  /**
   * Run a server-side recap of recent assistant activity and emit the
   * result as a synthetic `away_summary` system message. The provider is
   * looked up by the caller (Supervisor) and passed in to keep Process
   * free of provider-registry imports. See topics/recaps.md.
   *
   * Returns shape:
   *  - `supported: false` — provider does not implement recaps.
   *  - `supported: true, emitted: false` — supported but suppressed
   *    (no recent activity, already in-flight, etc.).
   *  - `supported: true, emitted: true` — recap was generated and emitted.
   */
  async requestRecap(
    provider: AgentProvider,
    options?: { sinceMs?: number | null },
  ): Promise<RecapRequestResult> {
    if (this.recapPausedUntilUserTurn) {
      return {
        supported: true,
        emitted: false,
        reason: "recaps paused until next user turn",
      };
    }
    if (this._recapMode === "off") {
      return {
        supported: true,
        emitted: false,
        reason: "recaps disabled for this session",
      };
    }
    if (this._recapMode === "native") {
      if (!provider.supportsNativeRecaps) {
        return {
          supported: false,
          emitted: false,
          reason: "provider does not support native recaps",
        };
      }
      return {
        supported: true,
        emitted: false,
        reason: "native recaps are provider-owned",
      };
    }
    if (this._recapMode === "fork") {
      return {
        supported: true,
        emitted: false,
        reason: "forked recaps are supervisor-owned",
      };
    }
    if (!provider.supportsRecaps || !provider.generateSummary) {
      return {
        supported: false,
        emitted: false,
        reason: "provider does not support recaps",
      };
    }
    if (this.recapInFlight) {
      return {
        supported: true,
        emitted: false,
        reason: "recap already in flight",
      };
    }
    const sinceMs = options?.sinceMs ?? null;
    if (this.lifecycle.state.type === "in-turn") {
      this.pendingRecapRequest = { provider, sinceMs };
      return {
        supported: true,
        emitted: false,
        reason: "recap deferred until turn completes",
      };
    }

    return this.generateAndEmitRecap(provider, sinceMs);
  }

  async requestTailedRecapFallback(
    provider: AgentProvider,
    options?: { sinceMs?: number | null },
  ): Promise<RecapRequestResult> {
    if (this.recapPausedUntilUserTurn) {
      return {
        supported: true,
        emitted: false,
        reason: "recaps paused until next user turn",
      };
    }
    if (!provider.supportsRecaps || !provider.generateSummary) {
      return {
        supported: false,
        emitted: false,
        reason: "provider does not support recaps",
      };
    }

    if (this.recapInFlight) {
      return {
        supported: true,
        emitted: false,
        reason: "recap already in flight",
      };
    }

    const sinceMs = options?.sinceMs ?? null;
    if (this.lifecycle.state.type === "in-turn") {
      this.pendingRecapRequest = { provider, sinceMs };
      return {
        supported: true,
        emitted: false,
        reason: "recap deferred until turn completes",
      };
    }

    return this.generateAndEmitRecap(provider, sinceMs);
  }

  private async generateAndEmitRecap(
    provider: AgentProvider,
    sinceMs: number | null,
  ): Promise<RecapRequestResult> {
    if (!provider.supportsRecaps || !provider.generateSummary) {
      return {
        supported: false,
        emitted: false,
        reason: "provider does not support recaps",
      };
    }

    const nativeRecap = await this.waitForNativeRecapSince(
      sinceMs,
      provider.supportsNativeRecaps ? this.nativeFallbackGraceMs : 0,
    );
    if (this.recapPausedUntilUserTurn) {
      return {
        supported: true,
        emitted: false,
        reason: "recaps paused until next user turn",
      };
    }
    if (nativeRecap) {
      return {
        supported: true,
        emitted: true,
        reason: "native recap emitted",
        text: nativeRecap.text,
      };
    }

    const recent = this.getRecentAssistantText(sinceMs);
    if (recent.length === 0) {
      return {
        supported: true,
        emitted: false,
        reason: "no recent assistant activity to summarize",
      };
    }

    if (this._helperSideModel.startsWith("helper-target:")) {
      return {
        supported: true,
        emitted: false,
        reason:
          "Helper targets were removed; select a provider-local recap model",
      };
    }

    this.recapInFlight = true;
    try {
      const text = (
        await provider.generateSummary({
          purpose: "recap",
          strategy: "side-session",
          recentAssistantText: recent,
          ...recapSideModelOptions(this._helperSideModel, this.session),
        })
      ).text.trim();
      if (this.recapPausedUntilUserTurn) {
        return {
          supported: true,
          emitted: false,
          reason: "recaps paused until next user turn",
        };
      }
      if (!text) {
        return {
          supported: true,
          emitted: false,
          reason: "provider returned empty recap",
        };
      }
      const lateNativeRecap = this.getNativeRecapSince(sinceMs);
      if (lateNativeRecap) {
        return {
          supported: true,
          emitted: true,
          reason: "native recap emitted",
          text: lateNativeRecap.text,
        };
      }
      const syntheticMessage = this.transcript.emitSyntheticSystemMessage(
        "away_summary",
        text,
      );
      return { supported: true, emitted: true, text, syntheticMessage };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const log = getLogger();
      log.warn(
        {
          event: "session_recap_failed",
          sessionId: this.session.sessionId,
          processId: this.session.id,
          projectId: this.session.projectId,
          error: reason,
        },
        `Recap generation failed: ${reason}`,
      );
      return { supported: true, emitted: false, reason };
    } finally {
      this.recapInFlight = false;
    }
  }

  flushPendingRecapRequest(): void {
    const pending = this.pendingRecapRequest;
    if (
      !pending ||
      this.recapInFlight ||
      this.lifecycle.state.type !== "idle"
    ) {
      return;
    }
    this.pendingRecapRequest = null;
    void this.generateAndEmitRecap(pending.provider, pending.sinceMs).then(
      (result) => {
        if (result.emitted) {
          this.lifecycle.emit({ type: "recap-result", result });
        }
      },
    );
  }
}
