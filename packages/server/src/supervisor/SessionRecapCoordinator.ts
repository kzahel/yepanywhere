import { getLogger } from "../logging/logger.js";
import {
  resolveInheritedForkModel,
  type AgentProvider,
  type SummaryGenerationRequest,
  type SummaryGenerationResult,
} from "../sdk/providers/types.js";
import { getSessionSandboxSettingsError } from "../session-sandbox.js";
import { formatAgentRecapExcerpt } from "../sessions/agent-excerpt.js";
import {
  latestRecapMessage,
  messageTimestampMs,
} from "../sessions/recap-overlays.js";
import type { SessionUpdatedEvent } from "../watcher/EventBus.js";
import type { Process } from "./Process.js";
import { forkSummarySource } from "./fork-summary-source.js";
import type { ModelSettings } from "./model-settings.js";
import type {
  SessionCopyOptions,
  SessionCopyResult,
} from "./session-copy-types.js";
import { NATIVE_RECAP_FALLBACK_GRACE_MS } from "./process-recaps.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import type { RecapRequestResult } from "./types.js";
import type { ProviderName } from "@yep-anywhere/shared";
import { archiveHelperFork } from "./helper-fork-archive.js";

export interface SupervisorRecapHost
  extends Pick<SupervisorOptions, "eventBus" | "sessionMetadataService"> {
  getProcess(processId: string): Process | undefined;
  isAutomationPausedUntilUserTurn(sessionId: string): boolean;
  resolveProvider(modelSettings?: ModelSettings): AgentProvider | null;
  forkSession(options: SessionCopyOptions): Promise<SessionCopyResult>;
  generateSummary(
    providerName: ProviderName | undefined,
    request: SummaryGenerationRequest<string>,
  ): Promise<SummaryGenerationResult>;
}

/** A recap request's public outcome. */
export interface RecapOutcome {
  supported: boolean;
  emitted: boolean;
  reason?: string;
  text?: string;
}

/**
 * Owns away-recap requests for live sessions: mode dispatch, the forked
 * generator and its cancellation, durable recap overlays, and the pause that
 * holds until the next user turn.
 */
export class SessionRecapCoordinator {
  // In-flight forked recaps, keyed by process id. The AbortController cancels
  // the generator-fork helper turn when the parent becomes active again, so a
  // returning user's new turn is never shadowed by a stale recap. See
  // topics/recaps.md.
  private readonly forkedRecapInFlight = new Map<string, AbortController>();
  private readonly pendingForkedRecapRequests = new Map<
    string,
    number | null
  >();
  private readonly recapPausedSessionIds = new Set<string>();

  constructor(private readonly host: SupervisorRecapHost) {}

  /** Drop a process's deferred request and abort its running generator. */
  forgetProcess(processId: string): void {
    this.pendingForkedRecapRequests.delete(processId);
    this.forkedRecapInFlight.get(processId)?.abort();
    this.forkedRecapInFlight.delete(processId);
  }

  publishRecapListUpdate(
    process: Process,
    text: string,
    timestamp = new Date().toISOString(),
  ): void {
    if (!this.host.eventBus) {
      return;
    }
    const lastAgentText = formatAgentRecapExcerpt(text);
    if (!lastAgentText) {
      return;
    }
    const event: SessionUpdatedEvent = {
      type: "session-updated",
      sessionId: process.sessionId,
      projectId: process.projectId,
      updatedAt: timestamp,
      lastAgentText,
      timestamp: new Date().toISOString(),
    };
    this.host.eventBus.emit(event);
  }

  async persistRecapOverlay(
    process: Process,
    message: NonNullable<RecapRequestResult["syntheticMessage"]>,
  ): Promise<void> {
    if (!this.host.sessionMetadataService) {
      return;
    }
    try {
      await this.host.sessionMetadataService.addRecapMessage(
        process.sessionId,
        message,
      );
    } catch (error) {
      getLogger().warn(
        {
          event: "session_recap_overlay_persist_failed",
          sessionId: process.sessionId,
          processId: process.id,
          projectId: process.projectId,
          error: error instanceof Error ? error.message : String(error),
        },
        `Failed to persist recap overlay: ${process.sessionId}`,
      );
    }
  }

  async handleRecapResult(
    process: Process,
    result: RecapRequestResult,
  ): Promise<void> {
    if (result.syntheticMessage) {
      await this.persistRecapOverlay(process, result.syntheticMessage);
    }
    if (result.emitted && result.text) {
      this.publishRecapListUpdate(
        process,
        result.text,
        result.syntheticMessage?.timestamp,
      );
    }
  }

  /**
   * Raise a recap's "summarize since" floor to the latest already-emitted
   * recap for the session. A recap covers the transcript through (about) its
   * own timestamp, so a second return event with no assistant output after
   * the last recap has nothing new to say — regenerating the same summary
   * from the same context is wasted work and stacks duplicate recap rows.
   */
  private recapFloorMs(
    sessionId: string,
    sinceMs: number | null,
  ): number | null {
    const recaps =
      this.host.sessionMetadataService?.getRecapMessages(sessionId);
    const latest = recaps ? latestRecapMessage(recaps) : undefined;
    const lastRecapMs = latest ? messageTimestampMs(latest) : null;
    if (lastRecapMs === null) {
      return sinceMs;
    }
    return sinceMs === null ? lastRecapMs : Math.max(sinceMs, lastRecapMs);
  }

  async requestForkedRecap(
    process: Process,
    provider: AgentProvider,
    sinceMs: number | null,
    options?: { revived?: boolean },
  ): Promise<RecapRequestResult> {
    if (!provider.supportsRecaps || !provider.generateSummary) {
      return {
        supported: false,
        emitted: false,
        reason: "provider does not support recaps",
      };
    }
    sinceMs = this.recapFloorMs(process.sessionId, sinceMs);
    if (
      this.host.sessionMetadataService?.getMetadata(process.sessionId)
        ?.routerBinding
    )
      return {
        supported: false,
        emitted: false,
        reason: "Separate helpers are unavailable for routed sessions",
      };
    if (typeof provider.forkSession !== "function") {
      return process.requestTailedRecapFallback(provider, { sinceMs });
    }
    if (this.forkedRecapInFlight.has(process.id)) {
      return {
        supported: true,
        emitted: false,
        reason: "recap already in flight",
      };
    }
    if (process.state.type === "in-turn") {
      this.pendingForkedRecapRequests.set(process.id, sinceMs);
      return {
        supported: true,
        emitted: false,
        reason: "recap deferred until turn completes",
      };
    }

    // A process freshly revived for this recap has an empty in-memory recap
    // buffer (it never streamed) and will not emit a native away_summary on its
    // own, so the native wait and the recent-text emptiness gate below would
    // both wrongly suppress. Skip them: the fork reads the transcript from disk,
    // and its own empty-text fallback handles a genuinely empty transcript.
    if (options?.revived !== true) {
      const nativeRecap = await process.waitForNativeRecapSince(
        sinceMs,
        provider.supportsNativeRecaps ? NATIVE_RECAP_FALLBACK_GRACE_MS : 0,
      );
      if (nativeRecap) {
        return {
          supported: true,
          emitted: true,
          reason: "native recap emitted",
          text: nativeRecap.text,
        };
      }

      const recent = process.getRecentAssistantText(sinceMs);
      if (recent.length === 0) {
        return {
          supported: true,
          emitted: false,
          reason: "no recent assistant activity to summarize",
        };
      }
    }

    const abortController = new AbortController();
    this.forkedRecapInFlight.set(process.id, abortController);
    let generatorSessionId: string | undefined;
    try {
      const generator = await this.host.forkSession({
        sessionId: process.sessionId,
        projectPath: process.sandboxProjectPath ?? process.projectPath,
        providerName: process.provider,
        title: "Recap generator",
        creation: {
          context: {
            owner: { kind: "superuser" },
            source: { kind: "internal", reason: "recap" },
          },
          authorize: async () => {},
        },
        sandboxLevel: process.sandboxEnforcement?.effective,
        sandboxStateKey: process.sandboxStateKey,
      });
      generatorSessionId = generator.sessionId;
      await archiveHelperFork(
        this.host,
        generator.sessionId,
        process.sessionId,
        "Recap generator",
        process.provider,
        process,
      );
      const text = (
        await this.host.generateSummary(process.provider, {
          purpose: "recap",
          strategy: "fork",
          ...forkSummarySource(generator),
          cwd: process.projectPath,
          model:
            generator.launchSettings.requestedModel ??
            resolveInheritedForkModel(
              process.requestedModel,
              process.resolvedModel,
              process.model,
            ),
          signal: abortController.signal,
        })
      ).text.trim();
      if (!text) {
        return process.requestTailedRecapFallback(provider, { sinceMs });
      }
      const lateNativeRecap = process.getNativeRecapSince(sinceMs);
      if (lateNativeRecap) {
        return {
          supported: true,
          emitted: true,
          reason: "native recap emitted",
          text: lateNativeRecap.text,
        };
      }
      const syntheticMessage = process.emitSyntheticSystemMessage(
        "away_summary",
        text,
      );
      return { supported: true, emitted: true, text, syntheticMessage };
    } catch (error) {
      // Cancellation on parent activity is expected, not a failure.
      if (abortController.signal.aborted) {
        const nativeRecap = process.getNativeRecapSince(sinceMs);
        if (nativeRecap) {
          return {
            supported: true,
            emitted: true,
            reason: "native recap emitted",
            text: nativeRecap.text,
          };
        }
        return {
          supported: true,
          emitted: false,
          reason: "recap cancelled by new activity",
        };
      }
      const reason = error instanceof Error ? error.message : String(error);
      getLogger().warn(
        {
          event: "session_forked_recap_failed",
          sessionId: process.sessionId,
          processId: process.id,
          projectId: process.projectId,
          providerName: process.provider,
          generatorSessionId,
          error: reason,
        },
        `Forked recap generation failed: ${reason}`,
      );
      return process.requestTailedRecapFallback(provider, { sinceMs });
    } finally {
      this.forkedRecapInFlight.delete(process.id);
    }
  }

  /**
   * Parent became active again: abort any in-flight forked recap (cancelling
   * the generator-fork helper turn) and drop a not-yet-started deferred
   * request, so a returning user's new turn is never shadowed by a stale
   * recap. See topics/fork-recap.md.
   */
  cancelInFlightForkedRecap(process: Process): void {
    const abortController = this.forkedRecapInFlight.get(process.id);
    if (abortController && !abortController.signal.aborted) {
      abortController.abort();
    }
    this.pendingForkedRecapRequests.delete(process.id);
  }

  flushPendingForkedRecapRequest(process: Process): void {
    if (
      this.host.isAutomationPausedUntilUserTurn(process.sessionId) ||
      process.recapMode !== "fork" ||
      process.state.type !== "idle" ||
      this.forkedRecapInFlight.has(process.id) ||
      !this.pendingForkedRecapRequests.has(process.id)
    ) {
      return;
    }
    const sinceMs = this.pendingForkedRecapRequests.get(process.id) ?? null;
    this.pendingForkedRecapRequests.delete(process.id);
    const provider = this.host.resolveProvider({
      providerName: process.provider,
    });
    if (!provider) {
      return;
    }
    void this.requestForkedRecap(process, provider, sinceMs).then((result) =>
      this.handleRecapResult(process, result),
    );
  }

  isRecapPausedUntilUserTurn(sessionId: string): boolean {
    return (
      this.recapPausedSessionIds.has(sessionId) ||
      this.host.sessionMetadataService?.getMetadata(sessionId)
        ?.recapPausedUntilUserTurn === true
    );
  }

  async pauseRecapsUntilUserTurn(processId: string): Promise<boolean> {
    const process = this.host.getProcess(processId);
    if (!process) {
      return false;
    }

    process.pauseRecapsUntilUserTurn();
    this.cancelInFlightForkedRecap(process);
    this.recapPausedSessionIds.add(process.sessionId);
    try {
      await this.host.sessionMetadataService?.updateMetadata(
        process.sessionId,
        {
          recapPausedUntilUserTurn: true,
        },
      );
    } catch (error) {
      getLogger().warn(
        {
          event: "session_recap_pause_persistence_failed",
          sessionId: process.sessionId,
          processId: process.id,
          projectId: process.projectId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to persist recap pause",
      );
    }
    return true;
  }

  resumeRecapsAfterUserTurn(process: Process): void {
    if (!this.isRecapPausedUntilUserTurn(process.sessionId)) {
      return;
    }

    this.recapPausedSessionIds.delete(process.sessionId);
    void this.host.sessionMetadataService
      ?.updateMetadata(process.sessionId, {
        recapPausedUntilUserTurn: false,
      })
      .catch((error) => {
        getLogger().warn(
          {
            event: "session_recap_resume_persistence_failed",
            sessionId: process.sessionId,
            processId: process.id,
            projectId: process.projectId,
            error: error instanceof Error ? error.message : String(error),
          },
          "Failed to persist recap resume",
        );
      });
  }

  async requestRecap(
    processId: string,
    options?: { sinceMs?: number | null; revived?: boolean },
  ): Promise<RecapOutcome> {
    const process = this.host.getProcess(processId);
    if (!process) {
      return {
        supported: false,
        emitted: false,
        reason: "process not found",
      };
    }
    if (
      this.host.sessionMetadataService?.getMetadata(process.sessionId)
        ?.routerBinding
    )
      return {
        supported: false,
        emitted: false,
        reason: "Separate recap helpers are unavailable for routed sessions",
      };
    if (this.isRecapPausedUntilUserTurn(process.sessionId)) {
      return {
        supported: true,
        emitted: false,
        reason: "recaps paused until next user turn",
      };
    }
    if (this.host.isAutomationPausedUntilUserTurn(process.sessionId)) {
      return {
        supported: true,
        emitted: false,
        reason: "automation paused until next user turn",
      };
    }
    const sandboxError = getSessionSandboxSettingsError(
      process.sandboxEnforcement?.effective,
      process.recapMode,
    );
    if (sandboxError) {
      return {
        supported: false,
        emitted: false,
        reason: sandboxError,
      };
    }

    const provider = this.host.resolveProvider({
      providerName: process.provider,
    });
    if (!provider) {
      return {
        supported: false,
        emitted: false,
        reason: "provider not found",
      };
    }

    const result =
      process.recapMode === "fork"
        ? await this.requestForkedRecap(
            process,
            provider,
            options?.sinceMs ?? null,
            { revived: options?.revived === true },
          )
        : await process.requestRecap(provider, {
            ...options,
            sinceMs: this.recapFloorMs(
              process.sessionId,
              options?.sinceMs ?? null,
            ),
          });
    await this.handleRecapResult(process, result);
    const { syntheticMessage: _syntheticMessage, ...publicResult } = result;
    return publicResult;
  }
}
