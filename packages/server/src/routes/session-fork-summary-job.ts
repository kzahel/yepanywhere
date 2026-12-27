import {
  type ProviderName,
  type TranscriptDisplayObject,
  type UrlProjectId,
  truncateSessionTitle,
} from "@yep-anywhere/shared";
import type { UserUsageService } from "../auth/UserUsageService.js";
import { getLogger } from "../logging/logger.js";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../metadata/index.js";
import type { ForkOrdinalClaim } from "../metadata/SessionMetadataService.js";
import type { PermissionMode } from "../sdk/types.js";
import {
  type CompactModelSettingsDeps,
  resolveCompactModelSettings,
} from "../sessions/session-compact-thresholds.js";
import {
  type createNewSessionRecorder,
  inheritedWorkingProject,
  persistLaunchMetadata,
  releaseFailedForkNumber,
} from "../sessions/session-launch-metadata.js";
import { settleLaunch } from "../sessions/session-launch-outcome.js";
import {
  inheritedSandboxSettings,
  persistedSandboxNetworkFirewall,
} from "../sessions/session-sandbox-inheritance.js";
import {
  forkSummaryTitleCandidate,
  forkTitleWithOrdinal,
} from "../sessions/session-successor-titles.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { forkSummarySource } from "../supervisor/fork-summary-source.js";
import { copiedSessionLaunch } from "../supervisor/creation-worktree.js";
import { successorWorktreeOwner } from "../supervisor/session-launch-folder.js";
import type { SessionCopyResult } from "../supervisor/session-copy-types.js";
import type { createSessionCreationRequests } from "./session-creation-requests.js";
import type { resolveForkAfterBoundary } from "./session-fork-boundary.js";

const GENERATOR_TITLE = "Fork summary generator";

type ForkSummaryDisplayObject = Extract<
  TranscriptDisplayObject,
  { kind: "fork-summary" }
>;

/** What a fork-summary job reads from the sessions route deps. */
export interface ForkSummaryJobDeps extends CompactModelSettingsDeps {
  /** The server's own lifetime. */
  signal?: AbortSignal;
  supervisor: Supervisor;
  sessionMetadataService: SessionMetadataService;
  userUsageService?: UserUsageService;
  getGlobalInstructions: () => string | undefined;
  recordNewSession: ReturnType<typeof createNewSessionRecorder>;
  /** Tells clients the source session's display objects changed. */
  announceDisplayObjects: (sessionId: string) => void;
}

/** Everything the starting request settled about its job. */
export interface ForkSummaryRequest {
  sessionId: string;
  projectId: UrlProjectId;
  providerName: ProviderName;
  sourceMessageId: string;
  sourceProjectPath: string;
  /** The project `sourceProjectPath` was a worktree of when the job started. */
  worktreeOwner: UrlProjectId | undefined;
  /** The source session's saved metadata when the job started. */
  metadata: SessionMetadata | undefined;
  boundary: Exclude<
    ReturnType<typeof resolveForkAfterBoundary>,
    { error: string }
  >;
  displayObjectId: string;
  /** Names the target when the summary yields no title. */
  baseTitle: string | undefined;
  forkLineageRootId: string;
  instructions: string | undefined;
  mode: PermissionMode | undefined;
  requestedModel: string | undefined;
  /** Aborted when the user cancels the job. */
  signal: AbortSignal;
  actor: string | undefined;
  targetCreation: () => ReturnType<
    ReturnType<typeof createSessionCreationRequests>["creationForRequest"]
  >;
}

/**
 * One fork-after-summary job: an archived generator fork summarizes the
 * source, then a second fork at the boundary continues from that summary.
 * The target stays archived until its continuation has started, so a failure
 * at any step leaves nothing new in session lists.
 */
export class ForkSummaryJob {
  private readonly deps: ForkSummaryJobDeps;
  private readonly request: ForkSummaryRequest;
  // What exists so far, for a failure to clean up.
  private generatorSessionId: string | undefined;
  private targetSessionId: string | undefined;
  private targetTitle: string | undefined;
  private targetProcessId: string | undefined;
  private ordinalClaim: ForkOrdinalClaim | undefined;

  constructor(deps: ForkSummaryJobDeps, request: ForkSummaryRequest) {
    this.deps = deps;
    this.request = request;
  }

  async run(): Promise<void> {
    try {
      const generator = await this.forkGenerator();
      const model =
        generator.launchSettings?.requestedModel ?? this.request.requestedModel;
      const summary = await this.generateSummary(generator, model);
      const title = await this.titleFor(summary);
      const target = await this.forkTarget(generator, summary, title);
      await this.continueTarget(target, { summary, title, model });
    } catch (error) {
      // Read first: a cancel that arrives during cleanup came after a failure.
      const cancelled =
        this.request.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError");
      await this.cleanUp(error);
      if (!cancelled) await this.reportFailure(error);
    }
  }

  /** Both forks run where the source does, and stay its worktree's. */
  private forkPlace() {
    const { metadata, projectId, sourceProjectPath } = this.request;
    return {
      projectPath: sourceProjectPath,
      worktreeOf: successorWorktreeOwner(
        metadata,
        projectId,
        sourceProjectPath,
      ),
      worktreeOwner: this.request.worktreeOwner,
      workingProjectId: inheritedWorkingProject(metadata, projectId),
    };
  }

  private throwIfCancelled(): void {
    if (this.request.signal.aborted) {
      throw new DOMException("Fork summary cancelled", "AbortError");
    }
  }

  private async updateDisplayObject(
    changes: Partial<Omit<ForkSummaryDisplayObject, "kind">>,
  ): Promise<void> {
    const { sessionId, displayObjectId } = this.request;
    await this.deps.sessionMetadataService.updateTranscriptDisplayObject(
      sessionId,
      displayObjectId,
      (object) =>
        object.kind !== "fork-summary" ? object : { ...object, ...changes },
    );
    this.deps.announceDisplayObjects(sessionId);
  }

  private recordGenerator(generatorSessionId: string): Promise<void> {
    return this.deps.recordNewSession(
      generatorSessionId,
      {},
      {
        title: GENERATOR_TITLE,
        archived: true,
        forkedFromSessionId: this.request.sessionId,
      },
    );
  }

  private async forkGenerator(): Promise<SessionCopyResult> {
    const { sessionId, providerName, metadata, signal } = this.request;
    const generator = await this.deps.supervisor.forkSession({
      creation: {
        context: {
          owner: { kind: "superuser" },
          source: { kind: "internal", reason: "fork-summary" },
        },
        authorize: async () => {
          if (this.deps.signal?.aborted || signal.aborted)
            throw new Error("Summary job was cancelled");
        },
      },
      sessionId,
      ...this.forkPlace(),
      providerName,
      title: GENERATOR_TITLE,
      ...inheritedSandboxSettings(metadata),
    });
    this.generatorSessionId = generator.sessionId;
    await this.recordGenerator(generator.sessionId);
    this.throwIfCancelled();
    return generator;
  }

  private async generateSummary(
    generator: SessionCopyResult,
    model: string | undefined,
  ): Promise<string> {
    const { boundary, providerName, signal } = this.request;
    const generated = await this.deps.supervisor.generateSummary(
      providerName,
      {
        purpose: "fork-after-summary",
        strategy: "fork",
        ...forkSummarySource(generator),
        cwd: this.request.sourceProjectPath,
        model,
        afterTurnMessageId: boundary.retainedThroughMessageId,
        afterTurnContext: boundary.retainedThroughContext,
        instructions: this.request.instructions,
        signal,
      },
      this.request.worktreeOwner,
    );
    this.throwIfCancelled();
    return generated.text;
  }

  /**
   * Claims a fork ordinal only when the generated summary yields no title, so
   * an unused number is not burned on every fork-after-summary.
   */
  private async titleFor(summary: string): Promise<string> {
    const summaryTitle = forkSummaryTitleCandidate(summary);
    if (summaryTitle) return truncateSessionTitle(summaryTitle);
    const { baseTitle, sessionId } = this.request;
    if (!baseTitle) return "Forked session";
    this.ordinalClaim =
      await this.deps.sessionMetadataService.nextForkOrdinal(sessionId);
    return forkTitleWithOrdinal(baseTitle, this.ordinalClaim?.ordinal ?? 1);
  }

  private async forkTarget(
    generator: SessionCopyResult,
    summary: string,
    title: string,
  ): Promise<SessionCopyResult> {
    const { sessionId, metadata, mode, boundary, signal } = this.request;
    this.targetTitle = title;
    const creation = this.request.targetCreation();
    const target = await this.deps.supervisor.forkSession({
      initialPrompt: summary,
      creation: {
        ...creation,
        requestId: `fork-summary-target-${this.request.displayObjectId}`,
        authorize: async (saved) => {
          if (signal.aborted) throw new Error("Fork summary was cancelled");
          return (await creation.authorize(saved)) ?? undefined;
        },
        onAccepted: async (saved) => {
          this.targetSessionId = saved.sessionId;
          await this.updateDisplayObject({ targetSessionId: saved.sessionId });
        },
      },
      sessionId,
      launchSettings: generator.launchSettings,
      launchOverrides:
        mode !== undefined ? { permissionMode: mode } : undefined,
      ...this.forkPlace(),
      providerName: this.request.providerName,
      ...(boundary.providerBoundary
        ? { boundary: boundary.providerBoundary }
        : { upToMessageId: boundary.retainedThroughMessageId }),
      title,
      ...inheritedSandboxSettings(metadata),
    });
    this.targetSessionId = target.sessionId;
    void this.deps.userUsageService?.recordSession(this.request.actor);
    // Hidden until its continuation starts.
    await this.deps.recordNewSession(
      target.sessionId,
      { archived: true, forkLineageRootId: this.request.forkLineageRootId },
      { title, forkedFromSessionId: sessionId },
    );
    this.throwIfCancelled();
    return target;
  }

  /** Starts the target on the summary, then shows it as the job's result. */
  private async continueTarget(
    target: SessionCopyResult,
    launch: { summary: string; title: string; model: string | undefined },
  ): Promise<void> {
    const { supervisor, sessionMetadataService, recordNewSession } = this.deps;
    const { metadata, mode, providerName, sourceProjectPath } = this.request;
    const { summary, title, model } = launch;
    const launched = await supervisor.resumeSession(
      target.sessionId,
      sourceProjectPath,
      { text: summary, mode },
      mode,
      {
        providerName,
        ...inheritedSandboxSettings({
          ...metadata,
          sandboxStateKey: target.sandboxStateKey ?? metadata?.sandboxStateKey,
        }),
        globalInstructions: this.deps.getGlobalInstructions(),
        model,
        promptSuggestionMode: metadata?.promptSuggestionMode,
        recapAfterSeconds: metadata?.recapAfterSeconds,
        ...resolveCompactModelSettings(this.deps, {
          provider: providerName,
          yaModelId: model,
        }),
      },
      copiedSessionLaunch(sessionMetadataService, target.sessionId),
    );
    const outcome = settleLaunch(launched, {
      whenQueued: "cancel",
      supervisor,
      notStartedError: "Fork summary could not start immediately",
    });
    if (outcome.kind === "refused") throw new Error(outcome.error);
    const { process } = outcome;
    this.targetProcessId = process.id;
    if (this.request.signal.aborted) {
      await supervisor.abortProcess(process.id);
      this.targetProcessId = undefined;
      this.throwIfCancelled();
    }

    await persistLaunchMetadata(sessionMetadataService, process.sessionId, {
      // The target's creation recorded the source's preferences; it
      // keeps the ones its continuation started with.
      promptSuggestionMode: process.promptSuggestionMode,
      recapAfterSeconds: process.recapAfterSeconds,
      sandbox: {
        level: metadata?.sandboxLevel ?? "none",
        networkFirewall: persistedSandboxNetworkFirewall(metadata),
        stateKey:
          process.sandboxStateKey ??
          target.sandboxStateKey ??
          metadata?.sandboxStateKey,
        projectPath: process.sandboxProjectPath ?? process.projectPath,
        projectId: process.launchProjectId,
      },
    });
    await recordNewSession(
      process.sessionId,
      { archived: false },
      { title, forkedFromSessionId: this.request.sessionId },
    );
    await this.updateDisplayObject({
      status: "ready",
      targetSessionId: process.sessionId,
      title,
      error: undefined,
    });
  }

  /** Runs one cleanup step; its failure is logged and stops nothing. */
  private async attemptCleanup(
    stage: string,
    step: () => Promise<unknown>,
  ): Promise<void> {
    try {
      await step();
    } catch (cleanupError) {
      const { sessionId, projectId, providerName } = this.request;
      getLogger().warn(
        {
          event: "fork_after_summary_cleanup_failed",
          sessionId,
          projectId,
          providerName,
          stage,
          error:
            cleanupError instanceof Error
              ? cleanupError.message
              : String(cleanupError),
        },
        "Fork-after-summary cleanup failed",
      );
    }
  }

  /** Archives both forks, gives back an unused number, stops the target. */
  private async cleanUp(error: unknown): Promise<void> {
    const {
      generatorSessionId,
      targetSessionId,
      targetTitle,
      targetProcessId,
    } = this;
    if (generatorSessionId) {
      await this.attemptCleanup("archive-generator", () =>
        this.recordGenerator(generatorSessionId),
      );
    }
    if (targetSessionId && targetTitle) {
      await this.attemptCleanup("archive-target", () =>
        this.deps.recordNewSession(
          targetSessionId,
          { archived: true },
          { title: targetTitle, forkedFromSessionId: this.request.sessionId },
        ),
      );
    } else {
      await this.attemptCleanup("release-fork-ordinal", () =>
        releaseFailedForkNumber(
          this.deps.sessionMetadataService,
          this.ordinalClaim,
          error,
        ),
      );
    }
    if (targetProcessId) {
      await this.attemptCleanup("abort-target-process", () =>
        this.deps.supervisor.abortProcess(targetProcessId),
      );
    }
  }

  private async reportFailure(error: unknown): Promise<void> {
    const { sessionId, projectId, providerName, sourceMessageId } =
      this.request;
    const message =
      error instanceof Error ? error.message : "Summary generation failed";
    getLogger().warn(
      {
        event: "fork_after_summary_failed",
        sessionId,
        projectId,
        providerName,
        sourceMessageId,
        error: message,
      },
      "Fork-after-summary job failed",
    );
    await this.attemptCleanup("persist-error-state", () =>
      this.updateDisplayObject({ status: "error", error: message }),
    );
  }
}
