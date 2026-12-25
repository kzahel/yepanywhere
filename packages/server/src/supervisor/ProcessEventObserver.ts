import type { SessionTokenUsageRecorder } from "../auth/SessionTokenUsageRecorder.js";
import { recordTurnInterruption } from "../codex/turn-interruption.js";
import { getLogger } from "../logging/logger.js";
import type { AgentProvider } from "../sdk/providers/types.js";
import type { SDKMessage } from "../sdk/types.js";
import type { CacheMissBillingMonitor } from "../services/CacheMissBillingMonitor.js";
import type { HarnessProcessContext } from "../sessions/NestedHarnessRelationshipService.js";
import {
  isAwaySummaryMessage,
  toDurableRecapMessage,
} from "../sessions/recap-overlays.js";
import { publishProviderPhaseChange } from "../sessions/session-provider-phase.js";
import type { PatientQueueMaintenance } from "./PatientQueueMaintenance.js";
import type { Process } from "./Process.js";
import type { SessionActivationCoordinator } from "./SessionActivationCoordinator.js";
import type { SessionCompactionCoordinator } from "./SessionCompactionCoordinator.js";
import type { SessionRecapCoordinator } from "./SessionRecapCoordinator.js";
import type { SupervisorEventPublisher } from "./SupervisorEventPublisher.js";
import type { TerminalProviderStatuses } from "./TerminalProviderStatuses.js";
import { handleNonHumanUserTurnEvent } from "./non-human-user-turn.js";
import { discardRefusedRewind } from "./pending-rewind.js";
import {
  isCompactBoundaryMessage,
  isCompactSuccessStatus,
} from "./resume-compaction.js";
import { isResumeDropsTurnRefusal } from "./resume-truncation.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import type { ProcessEvent } from "./types.js";
import type { ProviderName } from "@yep-anywhere/shared";

type EventOf<Type extends ProcessEvent["type"]> = Extract<
  ProcessEvent,
  { type: Type }
>;

export interface ProcessEventObserverHost
  extends Pick<
    SupervisorOptions,
    | "dirtyFileEditorService"
    | "eventBus"
    | "harnessRelationships"
    | "onContextWindowObserved"
    | "sessionInput"
    | "sessionMetadataService"
    | "toolResultMediaStore"
  > {
  tokenUsageRecorder: SessionTokenUsageRecorder;
  cacheMissBillingMonitor: CacheMissBillingMonitor;
  activation: Pick<
    SessionActivationCoordinator,
    "scheduleLaunchSettingsPersistence" | "settleStoppingProcessLaunchSettings"
  >;
  compaction: SessionCompactionCoordinator;
  recaps: SessionRecapCoordinator;
  events: SupervisorEventPublisher;
  patientQueues: Pick<PatientQueueMaintenance, "schedulePatientDeferredCheck">;
  terminalStatuses: TerminalProviderStatuses;
  refreshInstructionRestoration(process: Process): Promise<void>;
  resumeAutomationAfterUserTurn(process: Process): void;
  finalizePendingDone(process: Process): Promise<unknown>;
  unregisterProcess(process: Process): void;
  /** The provider a live process launched through, for alias resolution. */
  launchedProvider(name: ProviderName): AgentProvider | null;
}

/**
 * Subscribes once to each live process and routes its events to the owners
 * they concern: metadata, billing, compaction, recaps, patient queues and the
 * server event bus.
 */
export class ProcessEventObserver {
  private readonly observedProcessIds = new Set<string>();

  constructor(private readonly host: ProcessEventObserverHost) {}

  forgetProcess(processId: string): void {
    this.observedProcessIds.delete(processId);
  }

  observeProcessEvents(process: Process): void {
    if (this.observedProcessIds.has(process.id)) return;
    this.observedProcessIds.add(process.id);
    const harnessContext: HarnessProcessContext = {
      id: process.id,
      sessionId: process.sessionId,
      projectPath: process.projectPath,
      provider: process.provider,
      confined: !!process.sandboxEnforcement,
    };
    this.host.harnessRelationships?.registerProcess(harnessContext);
    this.host.toolResultMediaStore?.observeGalleryProcess(process);
    process.subscribe((event) => {
      if (
        event.type === "state-change" ||
        event.type === "user-turn-accepted"
      ) {
        void this.host.refreshInstructionRestoration(process);
      }
      this.handleEvent(process, harnessContext, event);
    });
    // After subscribing, so a launch alias resolved here is published too.
    const provider = this.host.launchedProvider(process.provider);
    if (provider?.resolveLaunchModel) {
      process.useModelResolver((model) => provider.resolveLaunchModel?.(model));
    }
  }

  private handleEvent(
    process: Process,
    harnessContext: HarnessProcessContext,
    event: ProcessEvent,
  ): void {
    switch (event.type) {
      case "non-human-user-turn":
      case "non-human-user-turn-id-resolved":
        handleNonHumanUserTurnEvent(
          {
            sessionMetadataService: this.host.sessionMetadataService,
            eventBus: this.host.eventBus,
          },
          process,
          event,
        );
        return;
      case "provider-turn-started":
        // A provider that never emits a `result` frame would otherwise let one
        // turn's charge run into the next; the new turn's start closes it.
        this.host.tokenUsageRecorder.flush(process);
        this.host.cacheMissBillingMonitor.observeProviderTurnStarted(
          process,
          event.turnKind,
          event.startedAtMs,
        );
        return;
      case "user-turn-accepted":
        // Server receipt is the fallback boundary for an older reload-safe
        // worker. A worker that reports provider yield replaces it with the
        // later authoritative boundary before usage arrives.
        this.host.cacheMissBillingMonitor.observeUserTurnStarted(
          process,
          event.startedAtMs,
        );
        this.host.recaps.resumeRecapsAfterUserTurn(process);
        this.host.resumeAutomationAfterUserTurn(process);
        return;
      case "mode-change":
      case "configuration-applied":
        this.host.activation.scheduleLaunchSettingsPersistence(
          process,
          event.type === "mode-change" ? "permissionMode" : event.setting,
        );
        return;
      case "model-resolved":
        // Clients opened on the launch alias learn the served model now,
        // rather than only on their next reload.
        this.host.eventBus?.emit({
          type: "session-updated",
          sessionId: process.sessionId,
          projectId: process.projectId,
          model: event.model,
          timestamp: new Date().toISOString(),
        });
        return;
      case "idle-reap":
        this.host.events.emitSessionAborted(
          process.sessionId,
          process.projectId,
          "idle-reap",
        );
        return;
      case "complete":
        this.forgetFileAndHarnessActivity(process, harnessContext);
        void this.host.activation.settleStoppingProcessLaunchSettings(process);
        this.host.unregisterProcess(process);
        return;
      case "message":
        this.handleMessage(process, harnessContext, event.message);
        return;
      case "recap-result":
        void this.host.recaps.handleRecapResult(process, event.result);
        return;
      case "context-window-observed":
        this.host.onContextWindowObserved?.(
          event.model,
          event.contextWindow,
          event.provider,
        );
        return;
      case "state-change":
        this.handleStateChange(process, event);
        return;
      case "deferred-queue":
        this.handleDeferredQueue(process, event);
        return;
      case "terminated":
        this.handleTerminated(process, harnessContext, event);
        return;
      case "provider-runtime-status-change":
        if (event.status?.kind === "terminal") {
          this.host.terminalStatuses.retain(process.sessionId, event.status);
        }
        this.host.events.emitProviderRuntimeStatusChange(
          process.sessionId,
          process.projectId,
          event.status,
        );
        return;
    }
  }

  private forgetFileAndHarnessActivity(
    process: Process,
    harnessContext: HarnessProcessContext,
  ): void {
    this.host.dirtyFileEditorService?.forgetProcess(process.id);
    this.host.harnessRelationships?.forgetProcess(
      harnessContext,
      process.isDetachingForServerReload ? "reload" : "ended",
    );
  }

  private handleMessage(
    process: Process,
    harnessContext: HarnessProcessContext,
    message: SDKMessage,
  ): void {
    this.host.harnessRelationships?.observeMessage(harnessContext, message);
    this.host.dirtyFileEditorService?.observeMessage(process, message);
    recordTurnInterruption(
      this.host.sessionMetadataService,
      process.sessionId,
      message,
    );
    if (isCompactBoundaryMessage(message) || isCompactSuccessStatus(message)) {
      this.host.compaction.noteCompactionSettled(process);
      this.host.sessionInput?.compacted(process.sessionId);
      this.host.compaction.notePostCompactAction(process);
      if (process.state.type === "idle") {
        void this.host.compaction.maybePostCompactAction(process);
      }
    }
    if (message.type === "user") {
      this.clearTerminalStatus(process);
    }
    if (process.appliedRewindRecordId) {
      if (isResumeDropsTurnRefusal(message)) {
        void discardRefusedRewind(this.host, process);
      } else if (message.type === "result") {
        // The truncating resume was accepted; the record is history now.
        process.appliedRewindRecordId = undefined;
      }
    }
    this.host.cacheMissBillingMonitor.observeMessage(process, message);
    this.host.tokenUsageRecorder.observeMessage(process, message);
    if (message.type === "result") {
      this.host.tokenUsageRecorder.flush(process);
    }
    this.recordNativeRecap(process, message);
  }

  /** A provider's own recap replaces the one YA may be generating. */
  private recordNativeRecap(process: Process, message: SDKMessage): void {
    if (!isAwaySummaryMessage(message) || message.isSynthetic === true) return;
    const durable = toDurableRecapMessage(message, "provider-native");
    if (!durable) return;
    void this.host.recaps.persistRecapOverlay(process, durable);
    this.host.recaps.publishRecapListUpdate(
      process,
      durable.content,
      durable.timestamp,
    );
    this.host.recaps.cancelInFlightForkedRecap(process);
  }

  private clearTerminalStatus({ sessionId, projectId }: Process): void {
    if (!this.host.terminalStatuses.clear(sessionId)) return;
    this.host.events.emitProviderRuntimeStatusChange(
      sessionId,
      projectId,
      null,
    );
  }

  private handleStateChange(
    process: Process,
    event: EventOf<"state-change">,
  ): void {
    // Emit agent activity change for all states that clients need to track
    // This includes in-turn/waiting-input (active) and idle (inactive)
    if (
      event.state.type === "in-turn" ||
      event.state.type === "waiting-input" ||
      event.state.type === "idle"
    ) {
      this.host.events.emitProcessActivity(process);
    }
    // Emit worker activity on any state change (affects hasActiveWork)
    this.host.events.emitWorkerActivity();
    // A fresh idle boundary starts the patient-queue quiet clock; arm a
    // prompt re-check rather than waiting for the fallback deadline.
    if (event.state.type === "idle" && process.hasPatientDeferredMessages()) {
      this.host.patientQueues.schedulePatientDeferredCheck(process, 250);
    }
    if (event.state.type === "idle") {
      if (!process.isRetainingProviderWork()) {
        void this.host.finalizePendingDone(process);
      }
      this.host.recaps.flushPendingForkedRecapRequest(process);
      // A held topic shift is delivery-bound; let it claim compaction
      // before speculative threshold compaction does.
      void this.host.compaction.maybeRunPatientCompactionGate(process);
      void this.host.compaction.maybeCompactAfterIdle(process);
      void this.host.compaction.maybePostCompactAction(process);
    }
    // Parent started a new turn: cancel any in-flight/deferred forked recap
    // so a returning user's live turn is not shadowed by a stale recap.
    if (event.state.type === "in-turn") {
      this.host.recaps.cancelInFlightForkedRecap(process);
    }
  }

  private handleDeferredQueue(
    process: Process,
    event: EventOf<"deferred-queue">,
  ): void {
    // A republished entry moved no queue, so it is not worker activity:
    // Project Queue restarts its quiet window on every such event, and a
    // held patient /clearloop republishes on each of its re-checks.
    if (event.republished) return;
    if (
      event.reason === "queued" &&
      process.state.type === "idle" &&
      process.hasPatientDeferredMessages()
    ) {
      this.host.patientQueues.schedulePatientDeferredCheck(process, 250);
    }
    this.host.events.emitWorkerActivity();
  }

  private handleTerminated(
    process: Process,
    harnessContext: HarnessProcessContext,
    event: EventOf<"terminated">,
  ): void {
    this.forgetFileAndHarnessActivity(process, harnessContext);
    if (event.failureNotice) {
      void this.host.sessionMetadataService
        ?.addLocalCommandMessage(process.sessionId, event.failureNotice)
        .catch((error: unknown) => {
          getLogger().warn(
            {
              event: "provider_failure_notice_persist_failed",
              sessionId: process.sessionId,
              errorMessage:
                error instanceof Error ? error.message : String(error),
            },
            `Failed to persist provider failure notice: ${process.sessionId}`,
          );
        });
    }
    this.host.events.emitProcessTerminated(
      process.sessionId,
      process.projectId,
      process.id,
      process.provider,
      event.reason,
    );
  }

  handleProviderRetentionChanged(processHolder: {
    process: Process | null;
  }): void {
    const process = processHolder.process;
    if (process) publishProviderPhaseChange(this.host.eventBus, process);
    // A snapshot that leaves `retained` alone only refreshes liveness and phase.
    if (!process?.handleProviderRetentionChanged()) return;
    this.host.events.emitWorkerActivity();
    // Background work starting/finishing flips an idle session between active
    // and idle without a state change; publish it so row indicators stay live.
    if (process.state.type === "idle") {
      this.host.events.emitProcessActivity(process);
      if (!process.isRetainingProviderWork()) {
        if (process.hasPatientDeferredMessages())
          this.host.patientQueues.schedulePatientDeferredCheck(process, 250);
        void this.host.finalizePendingDone(process);
        process.promoteDeferredAfterCompactionGate();
        void this.host.compaction.maybeCompactAfterIdle(process);
        void this.host.compaction.maybePostCompactAction(process);
      }
    }
  }
}
