import { getLogger } from "../logging/logger.js";
import type { AgentProvider } from "../sdk/providers/types.js";
import { assertProviderSupported } from "../sdk/providers/unsupported-provider.js";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import type { Process } from "./Process.js";
import type { ProviderSessionLauncher } from "./ProviderSessionLauncher.js";
import type { SavedCreationDispatcher } from "./SavedCreationDispatcher.js";
import {
  canApplyThinkingConfigDynamically,
  thinkingConfigsEqual,
  type SessionActivationCoordinator,
  type SessionReactivationOptions,
} from "./SessionActivationCoordinator.js";
import type { QueuedResponse, WorkerQueue } from "./WorkerQueue.js";
import type { DrainingHostTransition } from "./draining-host-transition.js";
import {
  applyLiveConfiguration,
  requestedLiveConfiguration,
  toggleThinking,
  type LiveConfigurationRequest,
} from "./live-configuration-request.js";
import type { ModelSettings } from "./model-settings.js";
import { queueProcessMessage } from "./queue-process-message.js";
import { queueAfterResumeCompaction } from "./resume-compaction.js";
import {
  STARTUP_INCOMPLETE,
  SessionMessageRejectedError,
  type QueueFullResponse,
  type SessionLaunchOptions,
} from "./session-launch-contract.js";
import {
  assertStoppedResume,
  resumeColdWorker,
} from "./session-worker-launches.js";
import {
  assertProcessSandboxMatches,
  assertSessionSandboxSettings,
  withSettledLaunch,
} from "./settled-session-launch.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import { isYaSessionId, type UrlProjectId } from "@yep-anywhere/shared";

export interface SupervisorResumeHost
  extends Pick<
    SupervisorOptions,
    "agentAuthRouter" | "sessionMetadataService"
  > {
  activation: SessionActivationCoordinator;
  hostTransition: Pick<DrainingHostTransition, "migrate">;
  workerQueue: WorkerQueue;
  creations: Pick<
    SavedCreationDispatcher,
    | "hostedSavedLaunch"
    | "isSavedHostedSession"
    | "reconcileHostedCreation"
    | "requiresRetainedHostedRuntime"
  >;
  launcher: Pick<
    ProviderSessionLauncher,
    "settleProviderSessionId" | "startProviderSession" | "startSessionInternal"
  >;
  getProcessForSession(sessionId: string): Process | undefined;
  resolveProvider(modelSettings?: ModelSettings): AgentProvider | null;
  assertProviderOwnershipSettled(process: Process, action: string): void;
  unregisterProcess(process: Process): void;
  isAtCapacity(): boolean;
  findPreemptableWorker(): Process | undefined;
  preemptWorker(process: Process): Promise<void>;
  /** Re-enter resume from the top, behind any migration of the session. */
  resumeSession(
    sessionId: string,
    projectPath: string,
    message: UserMessage,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
    launchOptions?: SessionLaunchOptions,
  ): Promise<ResumeOutcome>;
}

type ResumeOutcome = Process | QueuedResponse | QueueFullResponse;

/** What became of a message sent to a session that had a live process. */
export type LiveDeliveryOutcome =
  | { success: true; process: Process; restarted: boolean }
  | { success: true; process?: undefined; restarted: true }
  | { success: false; error: string };

/** One message on its way to a session, with its settled launch place. */
interface ResumeDelivery {
  sessionId: string;
  projectPath: string;
  message: UserMessage;
  permissionMode: PermissionMode | undefined;
  /** What the sender asked for, before stored settings are merged in. */
  requested: ModelSettings | undefined;
  modelSettings: ModelSettings | undefined;
  launchOptions: SessionLaunchOptions | undefined;
  migrating: boolean;
  relaunch(
    mode: PermissionMode | undefined,
    settings: ModelSettings | undefined,
  ): Promise<ResumeOutcome>;
}

/** Check if thinking/effort settings changed */
function requestedThinkingChange(
  existingProcess: Process,
  modelSettings: ModelSettings | undefined,
) {
  const thinkingWasRequested = modelSettings?.thinking !== undefined;
  const effortWasRequested =
    thinkingWasRequested || modelSettings?.effort !== undefined;
  return {
    effortWasRequested,
    thinkingChanged:
      thinkingWasRequested &&
      !thinkingConfigsEqual(existingProcess.thinking, modelSettings?.thinking),
    effortChanged:
      effortWasRequested && existingProcess.effort !== modelSettings?.effort,
  };
}

function thinkingDisplay(
  thinking: ModelSettings["thinking"],
): string | undefined {
  return thinking?.type === "adaptive" || thinking?.type === "enabled"
    ? thinking.display
    : undefined;
}

/**
 * Brings an existing session back to work: reactivates it without input,
 * delivers a message to its live process, or resumes it on a cold worker.
 */
export class SessionResumeCoordinator {
  constructor(private readonly host: SupervisorResumeHost) {}

  /**
   * Reactivate an existing session: spawn a live harness process bound to the
   * session id WITHOUT delivering a user turn. The process resumes the session
   * and idles on the queue (the same state it occupies after a completed turn),
   * so the client can read live process state (model options, config) before
   * any message is sent. Idempotent: returns the existing live process if the
   * session is already owned.
   *
   * Provider-agnostic: rides the existing message-less resume path
   * (`createProviderSession` with `resumeSessionId`), so
   * Claude and Codex reactivate with no synthetic turn.
   */
  async reactivateSession(
    requestedProjectPath: string,
    resumeSessionId: string,
    permissionMode?: PermissionMode,
    requestedModelSettings?: ModelSettings,
    options?: SessionReactivationOptions,
  ): Promise<Process> {
    await this.host.creations.reconcileHostedCreation(resumeSessionId);
    const stored = isYaSessionId(resumeSessionId)
      ? this.host.sessionMetadataService?.identities?.resolveYa(resumeSessionId)
      : undefined;
    const startup = stored
      ? this.host.sessionMetadataService?.creations?.getForSession(
          stored.sessionId,
        )
      : undefined;
    assertProviderSupported(stored?.provider);
    if (
      stored &&
      startup?.request?.launch?.runtimeOwner !== "host" &&
      (!stored.native ||
        (startup &&
          (startup.attempt.state !== "bound" ||
            (startup.attempt.delivery !== "consumed" &&
              !startup.request?.intent))))
    )
      throw new SessionMessageRejectedError(STARTUP_INCOMPLETE);
    const { projectPath, projectId, modelSettings } = withSettledLaunch(
      this.host.sessionMetadataService,
      resumeSessionId,
      requestedProjectPath,
      requestedModelSettings,
    );
    assertSessionSandboxSettings(modelSettings);
    const overrides = options?.requestedOverrides;
    const overrideSettings = overrides?.modelSettings;
    const requestedOverrides = overrides
      ? {
          ...overrides,
          ...(overrideSettings
            ? {
                modelSettings: withSettledLaunch(
                  this.host.sessionMetadataService,
                  resumeSessionId,
                  projectPath,
                  overrideSettings,
                ).modelSettings,
              }
            : {}),
        }
      : {
          ...(permissionMode !== undefined ? { permissionMode } : {}),
          ...(modelSettings ? { modelSettings } : {}),
        };

    return this.host.activation.reactivate({
      projectPath,
      projectId,
      sessionId: resumeSessionId,
      permissionMode,
      modelSettings,
      requestedOverrides,
      prepareColdActivation: async () => {
        if (options?.retainedRuntimeOnly || !this.host.isAtCapacity()) return;
        const preemptable =
          options?.preempt === false
            ? undefined
            : this.host.findPreemptableWorker();
        if (preemptable) {
          await this.host.preemptWorker(preemptable);
          return;
        }
        // A background away-recap passes preempt:false: it should never evict
        // a live worker just to revive a different session for a recap.
        throw new Error(
          "Cannot reactivate: server is at worker capacity and no idle process can be preempted",
        );
      },
      launchCold: async (resolved) => {
        const provider = this.host.resolveProvider(resolved.modelSettings);
        if (!provider) throw new Error("Requested provider is not available");
        return this.host.launcher.startProviderSession(
          projectPath,
          projectId,
          undefined,
          resumeSessionId,
          resolved.permissionMode,
          { ...resolved.modelSettings, admissionTier: options?.admissionTier },
          provider,
          false,
          false,
          await this.host.creations.hostedSavedLaunch(resumeSessionId),
          options?.retainedRuntimeOnly,
        );
      },
    });
  }

  async resumeOrDeliver(
    sessionId: string,
    requestedProjectPath: string,
    message: UserMessage,
    permissionMode?: PermissionMode,
    requestedModelSettings?: ModelSettings,
    launchOptions?: SessionLaunchOptions,
    /** This call is the relaunch of a migration that holds the session. */
    migrating = false,
  ): Promise<ResumeOutcome> {
    if (
      requestedModelSettings?.resumeMode &&
      requestedModelSettings.resumeMode !== "full" &&
      this.host.creations.isSavedHostedSession(sessionId)
    )
      throw new SessionMessageRejectedError(
        "Saved hosted creation requires retained-owner resume",
      );
    await this.host.creations.reconcileHostedCreation(sessionId);
    this.assertStartupAcceptsInput(sessionId);
    const { projectPath, projectId, modelSettings } = withSettledLaunch(
      this.host.sessionMetadataService,
      sessionId,
      requestedProjectPath,
      requestedModelSettings,
    );
    assertSessionSandboxSettings(modelSettings);
    const delivery: ResumeDelivery = {
      sessionId,
      projectPath,
      message,
      permissionMode,
      requested: requestedModelSettings,
      modelSettings,
      launchOptions,
      migrating,
      relaunch: (mode, settings) =>
        this.resumeOrDeliver(
          sessionId,
          projectPath,
          message,
          mode,
          settings,
          launchOptions,
          true,
        ),
    };
    await this.host.activation.waitForActivation(sessionId);

    if (launchOptions?.authorizeResume)
      assertStoppedResume(this.host.getProcessForSession(sessionId));

    const existingProcess = this.host.getProcessForSession(sessionId);
    if (existingProcess) {
      this.host.assertProviderOwnershipSettled(existingProcess, "resume");
      // Check if process is terminated - if so, start a fresh one
      if (existingProcess.isTerminated) {
        this.host.unregisterProcess(existingProcess);
      } else {
        assertProcessSandboxMatches(existingProcess, modelSettings);
        const delivered = await this.deliverToLiveProcess(
          existingProcess,
          delivery,
        );
        if (delivered) return delivered;
      }
    }
    return this.resumeOnColdWorker(delivery, projectId);
  }

  /** Refuse input for a saved creation that has not finished starting. */
  private assertStartupAcceptsInput(sessionId: string): void {
    const identity = isYaSessionId(sessionId)
      ? this.host.sessionMetadataService?.identities?.resolveYa(sessionId)
      : undefined;
    const startup = identity
      ? this.host.sessionMetadataService?.creations?.statusForSession(
          identity.sessionId,
        )
      : undefined;
    assertProviderSupported(identity?.provider);
    const preparedIncumbent =
      startup?.initialInputExpected === false &&
      ["dispatching", "bound"].includes(startup.state) &&
      !this.host.getProcessForSession(sessionId)?.isTerminated &&
      Boolean(this.host.getProcessForSession(sessionId));
    if (
      identity &&
      !preparedIncumbent &&
      (!identity.native ||
        (startup &&
          (startup.state !== "bound" ||
            (startup.delivery !== "consumed" &&
              startup.initialInputExpected !== false))))
    ) {
      throw new SessionMessageRejectedError(STARTUP_INCOMPLETE);
    }
  }

  private resumeOnColdWorker(
    delivery: ResumeDelivery,
    projectId: UrlProjectId,
  ): Promise<ResumeOutcome> {
    const { sessionId, projectPath, message, permissionMode, modelSettings } =
      delivery;
    const { launchOptions } = delivery;
    return resumeColdWorker(
      sessionId,
      projectPath,
      message,
      permissionMode,
      modelSettings,
      { ...launchOptions, projectId: launchOptions?.projectId ?? projectId },
      {
        queue: this.host.workerQueue,
        activation: this.host.activation,
        getProcessForSession: (id) => this.host.getProcessForSession(id),
        isAtCapacity: () => this.host.isAtCapacity(),
        findPreemptableWorker: () => this.host.findPreemptableWorker(),
        preemptWorker: (process) => this.host.preemptWorker(process),
        startSession: (...args) =>
          this.host.launcher.startSessionInternal(...args),
        settleProviderSessionId: (process, id) =>
          this.host.launcher.settleProviderSessionId(process, id),
        // A migration's own retry must not wait for that migration.
        retry: () =>
          delivery.migrating
            ? delivery.relaunch(permissionMode, modelSettings)
            : this.host.resumeSession(
                sessionId,
                projectPath,
                message,
                permissionMode,
                modelSettings,
                launchOptions,
              ),
      },
    );
  }

  /**
   * Deliver to the session's live process. Undefined once that process has
   * been retired instead, so the caller starts a fresh one.
   */
  private async deliverToLiveProcess(
    existingProcess: Process,
    delivery: ResumeDelivery,
  ): Promise<ResumeOutcome | undefined> {
    const { sessionId, message, modelSettings, launchOptions } = delivery;
    const thinking = requestedThinkingChange(existingProcess, modelSettings);
    if (
      thinking.thinkingChanged ||
      thinking.effortChanged ||
      (modelSettings?.model && modelSettings.model !== existingProcess.model)
    ) {
      await this.host.agentAuthRouter?.validateSessionSettings(
        sessionId,
        modelSettings?.model ?? existingProcess.model,
        {
          thinking: modelSettings?.thinking ?? existingProcess.thinking,
          effort: thinking.effortWasRequested
            ? modelSettings?.effort
            : existingProcess.effort,
          serviceTier:
            modelSettings?.serviceTier ?? existingProcess.serviceTier,
        },
      );
    }
    if (thinking.thinkingChanged || thinking.effortChanged) {
      const kept = await this.applyThinkingChange(
        existingProcess,
        delivery,
        thinking,
      );
      if (!kept) return undefined;
    }
    // Update permission mode if specified
    if (delivery.permissionMode) {
      existingProcess.setPermissionMode(delivery.permissionMode);
    }
    if (existingProcess.isTerminated) return undefined;

    // Queue message to existing process (if we didn't fall through to restart)
    const moved =
      !delivery.migrating &&
      (await this.host.hostTransition.migrate(
        {
          process: existingProcess,
          projectPath: delivery.projectPath,
          message,
          requested: delivery.requested,
        },
        delivery.relaunch,
      ));
    if (moved) return moved.result;
    if (modelSettings?.resumeMode === "compact-first") {
      await queueAfterResumeCompaction({
        sessionMetadataService: this.host.sessionMetadataService,
        process: existingProcess,
        sessionId,
        message,
      });
      if (launchOptions?.requireProviderSessionId) {
        await this.host.launcher.settleProviderSessionId(existingProcess);
      }
      return existingProcess;
    }

    const result = await queueProcessMessage(
      existingProcess,
      message,
      this.host.sessionMetadataService,
    );
    if (result.success) {
      if (launchOptions?.requireProviderSessionId) {
        await this.host.launcher.settleProviderSessionId(existingProcess);
      }
      return existingProcess;
    }
    // A rejected command is not evidence that the worker died.
    if (!existingProcess.isTerminated) {
      throw new SessionMessageRejectedError(
        result.error ?? "Failed to queue message",
      );
    }
    // Failed to queue to a terminated process; clean up and start fresh.
    // Idle teardown may have started during an awaited configuration step.
    this.host.assertProviderOwnershipSettled(existingProcess, "resume");
    this.host.unregisterProcess(existingProcess);
    return undefined;
  }

  /**
   * Apply a thinking or effort change in place, or stop the process so its
   * replacement starts with it. Whether the process was kept.
   */
  private async applyThinkingChange(
    existingProcess: Process,
    { sessionId, modelSettings }: ResumeDelivery,
    change: { thinkingChanged: boolean; effortChanged: boolean },
  ): Promise<boolean> {
    const log = getLogger();
    if (
      change.thinkingChanged &&
      !change.effortChanged &&
      canApplyThinkingConfigDynamically(
        existingProcess.thinking,
        modelSettings?.thinking,
      ) &&
      existingProcess.supportsThinkingModeChange
    ) {
      const changed = await toggleThinking(
        existingProcess,
        modelSettings?.thinking,
        modelSettings?.effort,
      );
      if (!changed) {
        log.warn(
          {
            event: "thinking_mode_change_failed",
            sessionId,
            processId: existingProcess.id,
          },
          "Failed to change thinking mode dynamically",
        );
      }
      return true;
    }
    if (
      this.host.creations.isSavedHostedSession(sessionId) ||
      this.host.creations.requiresRetainedHostedRuntime(
        sessionId,
        modelSettings,
      )
    )
      throw new SessionMessageRejectedError(
        "Saved hosted session cannot replace its provider owner for configuration",
      );
    // Effort changed or no dynamic support: restart process
    log.info(
      {
        event: "thinking_mode_changed_restart",
        sessionId,
        processId: existingProcess.id,
        oldThinking: existingProcess.thinking?.type,
        oldThinkingDisplay: thinkingDisplay(existingProcess.thinking),
        oldEffort: existingProcess.effort,
        newThinking: modelSettings?.thinking?.type,
        newThinkingDisplay: thinkingDisplay(modelSettings?.thinking),
        newEffort: modelSettings?.effort,
      },
      "Thinking/effort changed, restarting process",
    );
    await existingProcess.abort();
    this.host.unregisterProcess(existingProcess);
    return false;
  }

  /**
   * Queue a message to a live session, applying live configuration when the
   * provider supports it and otherwise restarting with the new settings.
   */
  async configureAndQueue(
    sessionId: string,
    projectPath: string,
    message: UserMessage,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
  ): Promise<LiveDeliveryOutcome> {
    const process = this.host.getProcessForSession(sessionId);
    if (!process) {
      return { success: false, error: "No active process for session" };
    }

    if (process.isTerminated) {
      return { success: false, error: "Process terminated" };
    }

    // Record delivery intent at the ingress boundary, before the dynamic
    // thinking/effort/service-tier updates below can await. An idle-threshold
    // compaction check that is mid-flight must observe that a turn has arrived
    // and yield, even while the process still reports `idle` during those
    // awaits.
    process.noteInputIntent();

    const requested = requestedLiveConfiguration(
      process,
      message,
      modelSettings,
      this.host.resolveProvider({ providerName: process.provider }),
    );
    if (requested.changed) {
      await this.host.agentAuthRouter?.validateSessionSettings(
        sessionId,
        process.model,
        {
          thinking: requested.thinking,
          effort: requested.effort,
          serviceTier: requested.serviceTier,
        },
      );
      const kept = await applyLiveConfiguration(process, sessionId, requested);
      if (!kept) {
        await process.abort();
        this.host.unregisterProcess(process);
        return this.restartWithConfiguration(
          process,
          { sessionId, projectPath, message, permissionMode, modelSettings },
          requested,
        );
      }
    }

    // Queue to existing process (dynamic thinking change already applied if needed)
    if (permissionMode) {
      process.setPermissionMode(permissionMode);
    }
    process.updateCompactThresholdSettings({
      percent: requested.compact.compactAtContextPercent,
      contextWindow: requested.compact.compactAtContextWindow,
      forceYaOrchestratedCompaction:
        requested.compact.forceYaOrchestratedCompaction,
    });

    // The host move keeps the worker's own folder, which is what the preflight
    // checks; the caller names the project the session is filed under.
    const moved = await this.host.hostTransition.migrate(
      {
        process,
        projectPath: process.projectPath,
        message,
        requested: modelSettings,
      },
      (mode, settings) =>
        this.resumeOrDeliver(
          sessionId,
          process.projectPath,
          message,
          mode,
          settings,
          undefined,
          true,
        ),
    );
    if (moved) {
      if ("error" in moved.result)
        return { success: false, error: "Worker queue is full" };
      // A queued launch owns the message; a failure here would invite a resend.
      return "id" in moved.result
        ? { success: true, process: moved.result, restarted: true }
        : { success: true, restarted: true };
    }

    const result = await queueProcessMessage(
      process,
      message,
      this.host.sessionMetadataService,
    );
    if (result.success) {
      return { success: true, process, restarted: false };
    }

    return { success: false, error: result.error ?? "Failed to queue message" };
  }

  private async restartWithConfiguration(
    process: Process,
    delivery: Pick<
      ResumeDelivery,
      | "message"
      | "modelSettings"
      | "permissionMode"
      | "projectPath"
      | "sessionId"
    >,
    requested: LiveConfigurationRequest,
  ): Promise<LiveDeliveryOutcome> {
    const { modelSettings } = delivery;
    const restartModelSettings: ModelSettings = {
      ...modelSettings,
      ...requested.compact,
      claudeAutoCompactPercentOverride: requested.launchCompactPercentOverride,
      serviceTier: requested.serviceTier,
      recapMode: modelSettings?.recapMode ?? process.recapMode,
      recapAfterSeconds:
        modelSettings?.recapAfterSeconds ?? process.recapAfterSeconds,
      promptSuggestionMode:
        modelSettings?.promptSuggestionMode ?? process.promptSuggestionMode,
      helperSideModel:
        modelSettings?.helperSideModel ?? process.helperSideModel,
    };

    const result = await this.host.resumeSession(
      delivery.sessionId,
      delivery.projectPath,
      delivery.message,
      delivery.permissionMode,
      restartModelSettings,
    );

    if ("id" in result) {
      return { success: true, process: result, restarted: true };
    }
    return { success: false, error: "Request was queued or failed" };
  }
}
