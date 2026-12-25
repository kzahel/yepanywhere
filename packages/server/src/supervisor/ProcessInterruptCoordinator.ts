import { getLogger } from "../logging/logger.js";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import type { Process } from "./Process.js";
import type { SessionActivationCoordinator } from "./SessionActivationCoordinator.js";
import type { SupervisorEventPublisher } from "./SupervisorEventPublisher.js";
import type { QueuedResponse } from "./WorkerQueue.js";
import { whilePreparingInput } from "./input-preparation.js";
import type { ModelSettings } from "./model-settings.js";
import type { QueueFullResponse } from "./session-launch-contract.js";

export interface ProcessInterruptHost {
  interruptTimeoutMs: number;
  getProcess(processId: string): Process | undefined;
  pauseRecapsUntilUserTurn(processId: string): Promise<boolean>;
  settleStoppingProcessLaunchSettings: SessionActivationCoordinator["settleStoppingProcessLaunchSettings"];
  unregisterProcess(process: Process): void;
  emitSessionStopRequested: SupervisorEventPublisher["emitSessionStopRequested"];
  emitSessionAborted: SupervisorEventPublisher["emitSessionAborted"];
  reactivateSession(
    projectPath: string,
    sessionId: string,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
  ): Promise<Process>;
  resumeSession(
    sessionId: string,
    projectPath: string,
    message: UserMessage,
    permissionMode?: PermissionMode,
    modelSettings?: ModelSettings,
  ): Promise<Process | QueuedResponse | QueueFullResponse>;
}

/**
 * Stops the current turn. A provider that will not stop in time is aborted,
 * and the messages it had not consumed move to a replacement process.
 */
export class ProcessInterruptCoordinator {
  constructor(private readonly host: ProcessInterruptHost) {}

  /** Keep the provider alive unless the interrupt fails or times out. */
  async interruptProcess(
    processId: string,
    source = "ya",
  ): Promise<{ success: boolean; supported: boolean; hardAborted?: boolean }> {
    const process = this.host.getProcess(processId);
    if (!process) return { success: false, supported: false };
    // Never turn a compact refusal into interrupt-fallback abort/replay.
    // Explicit Stop/Kill still uses verified process termination.
    if (process.queuedCompactionBlocksInput)
      return { success: false, supported: true };

    if (process.supportsInterrupt) {
      this.host.emitSessionStopRequested(process.sessionId, process.projectId);
    }

    await this.host.pauseRecapsUntilUserTurn(processId);

    if (!process.supportsInterrupt) return { success: false, supported: false };

    const log = getLogger();
    const context = {
      source,
      sessionId: process.sessionId,
      processId: process.id,
      projectId: process.projectId,
    };
    log.info(
      {
        ...context,
        event: "session_interrupt_requested",
        currentState: process.state.type,
      },
      `Session interrupt requested: ${process.sessionId}`,
    );

    const { interrupted, timedOut } = await this.interruptProcessWithTimeout(
      process,
      source,
    );
    if (interrupted) return { success: true, supported: true };

    if (timedOut) {
      log.warn(
        {
          ...context,
          event: "session_interrupt_timeout",
          currentState: process.state.type,
          timeoutMs: this.host.interruptTimeoutMs,
        },
        `Session interrupt timed out; hard-aborting process: ${process.sessionId}`,
      );
    }

    log.warn(
      {
        ...context,
        event: "session_interrupt_incomplete",
        currentState: process.state.type,
      },
      `Session interrupt incomplete; hard-aborting process: ${process.sessionId}`,
    );

    const deferredMessages = await process.drainPendingUserMessages("promoted");
    this.host.emitSessionAborted(process.sessionId, process.projectId);
    await process.terminateAndWait("interrupt fallback abort");
    await this.host.settleStoppingProcessLaunchSettings(process);
    this.host.unregisterProcess(process);
    this.recoverDeferredMessagesAfterHardAbort(process, deferredMessages);
    return { success: false, supported: true, hardAborted: true };
  }

  private async interruptProcessWithTimeout(
    process: Process,
    source: string,
  ): Promise<{ interrupted: boolean; timedOut: boolean }> {
    const log = getLogger();
    const interruptPromise = process
      .interrupt({ source })
      .then((interrupted) => ({ interrupted, timedOut: false }))
      .catch((error) => {
        log.warn(
          {
            event: "session_interrupt_failed",
            sessionId: process.sessionId,
            processId: process.id,
            projectId: process.projectId,
            error: error instanceof Error ? error.message : String(error),
          },
          `Session interrupt failed: ${process.sessionId}`,
        );
        return { interrupted: false, timedOut: false };
      });

    if (
      !Number.isFinite(this.host.interruptTimeoutMs) ||
      this.host.interruptTimeoutMs <= 0
    ) {
      return interruptPromise;
    }

    let timeout: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<{
      interrupted: boolean;
      timedOut: boolean;
    }>((resolve) => {
      timeout = setTimeout(() => {
        resolve({ interrupted: false, timedOut: true });
      }, this.host.interruptTimeoutMs);
      timeout.unref?.();
    });

    try {
      return await Promise.race([interruptPromise, timeoutPromise]);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  private recoverDeferredMessagesAfterHardAbort(
    sourceProcess: Process,
    deferredMessages: UserMessage[],
  ): void {
    if (deferredMessages.length === 0) {
      return;
    }

    void this.resumeDeferredMessagesAfterHardAbort(
      sourceProcess,
      deferredMessages,
    ).catch((error) => {
      const log = getLogger();
      log.warn(
        {
          event: "deferred_recovery_failed",
          sessionId: sourceProcess.sessionId,
          processId: sourceProcess.id,
          projectId: sourceProcess.projectId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to recover deferred messages after hard abort",
      );
    });
  }

  private async resumeDeferredMessagesAfterHardAbort(
    sourceProcess: Process,
    deferredMessages: UserMessage[],
  ): Promise<void> {
    const [firstMessage, ...remainingMessages] = deferredMessages;
    if (!firstMessage) {
      return;
    }

    const providerName = sourceProcess.provider;

    const settings: ModelSettings = {
      model: sourceProcess.resolvedModel ?? sourceProcess.model,
      thinking: sourceProcess.thinking,
      effort: sourceProcess.effort,
      providerName,
      permissions: sourceProcess.permissions,
      recapAfterSeconds: sourceProcess.recapAfterSeconds,
    };
    // A queued compact is never a cold launch prompt. Reattach without input,
    // restore the ordered queue, then let its ordinary boundary dispatch it.
    const compactFirst = !!firstMessage.queuedCompact;
    const result = compactFirst
      ? await this.host.reactivateSession(
          sourceProcess.projectPath,
          sourceProcess.sessionId,
          firstMessage.mode ?? sourceProcess.permissionMode,
          settings,
        )
      : await this.host.resumeSession(
          sourceProcess.sessionId,
          sourceProcess.projectPath,
          firstMessage,
          firstMessage.mode ?? sourceProcess.permissionMode,
          settings,
        );

    const log = getLogger();
    if (!("id" in result)) {
      log.warn(
        {
          event: "deferred_recovery_not_started",
          sessionId: sourceProcess.sessionId,
          processId: sourceProcess.id,
          projectId: sourceProcess.projectId,
          recoveredCount: deferredMessages.length,
        },
        "Deferred recovery was queued or rejected after hard abort",
      );
      return;
    }

    for (const message of compactFirst ? deferredMessages : remainingMessages) {
      if (message.mode) {
        result.setPermissionMode(message.mode);
      }
      const queued = await whilePreparingInput(result, async () => {
        await result.primeSupportedCommandsForMessage(message);
        return result.deferMessage(message, { promoteIfReady: false });
      });
      if (!queued.success) {
        log.warn(
          {
            event: "deferred_recovery_enqueue_failed",
            sessionId: sourceProcess.sessionId,
            processId: result.id,
            projectId: sourceProcess.projectId,
            tempId: message.tempId,
            error: queued.error,
          },
          "Failed to recover deferred message on replacement process",
        );
      }
    }
    if (compactFirst) result.promoteDeferredAfterCompactionGate();
  }
}
