import { randomUUID } from "node:crypto";
import type {
  DurableSyntheticDoneMessage,
  SyntheticSessionBoundaryCommand,
} from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { NotificationService } from "../notifications/index.js";
import type { Process } from "./Process.js";

export interface SessionDoneResult {
  message: DurableSyntheticDoneMessage;
  paused: true;
  queued: boolean;
}

export interface SessionDoneCoordinatorOptions {
  sessionMetadataService?: SessionMetadataService;
  notificationService?: NotificationService;
  getProcessForSession(sessionId: string): Process | undefined;
  cancelInFlightForkedRecap(process: Process): void;
  requestMaintenanceSweep(): void;
}

function syntheticDoneMessage(
  uuid: string,
  timestamp: string,
  command: SyntheticSessionBoundaryCommand = "/done",
): DurableSyntheticDoneMessage {
  return {
    type: "user",
    content: command,
    message: { role: "user", content: command },
    timestamp,
    uuid,
    id: uuid,
    isSynthetic: true,
    yaSyntheticSource: "done",
  };
}

/**
 * Owns synthetic session-boundary requests, durable automation pause, and
 * finalize. Process still holds the Process-local `ya-command` chip and
 * idle-boundary hold; this coordinator is the persist/resume policy those
 * chips sit under.
 */
export class SessionDoneCoordinator {
  private readonly sessionOperationTails = new Map<string, Promise<void>>();

  constructor(private readonly options: SessionDoneCoordinatorOptions) {}

  isAutomationPausedUntilUserTurn(sessionId: string): boolean {
    return (
      this.options
        .getProcessForSession(sessionId)
        ?.hasPendingYaCommand("done") === true ||
      this.options.sessionMetadataService?.getMetadata(sessionId)
        ?.automationPausedUntilUserTurn === true
    );
  }

  recoverPendingDone(process: Process): void {
    const pending = this.options.sessionMetadataService?.getMetadata(
      process.sessionId,
    )?.pendingSyntheticDone;
    if (!pending || process.hasPendingYaCommand("done")) {
      return;
    }
    process.queueYaCommand("done", {
      content: pending.message.content,
      tempId: pending.message.uuid,
      timestamp: pending.message.timestamp,
      // A user-turn version counts turns within one Process, so the requesting
      // process's value means nothing to this one. Rebase on the replacement's
      // current count: the boundary still waits for a later real user turn,
      // measured where the wait now happens.
      userTurnVersion: process.userTurnVersion,
    });
    this.pauseLiveProcess(process);
  }

  async requestSessionDone(
    sessionId: string,
    command: SyntheticSessionBoundaryCommand = "/done",
  ): Promise<SessionDoneResult> {
    return this.runSessionOperation(sessionId, () =>
      this.requestSessionDoneLocked(sessionId, command),
    );
  }

  async requestSessionBoundaryForStop(
    sessionId: string,
    command: SyntheticSessionBoundaryCommand,
  ): Promise<SessionDoneResult> {
    return this.runSessionOperation(sessionId, async () => {
      const boundary = await this.requestSessionDoneLocked(sessionId, command);
      if (!boundary.queued) return boundary;

      const process = this.options.getProcessForSession(sessionId);
      const message = process
        ? await this.finalizePendingDoneLocked(process)
        : await this.finalizePendingDoneWithoutProcessLocked(sessionId);
      if (!message) {
        throw new Error(
          `Failed to finalize ${command} for session ${sessionId}`,
        );
      }
      return { message, paused: true, queued: false };
    });
  }

  private async requestSessionDoneLocked(
    sessionId: string,
    command: SyntheticSessionBoundaryCommand,
  ): Promise<SessionDoneResult> {
    const metadata = this.requireMetadata();
    const process = this.options.getProcessForSession(sessionId);
    const existing = process?.getPendingYaCommand("done");
    const persisted = metadata.getMetadata(sessionId)?.pendingSyntheticDone;
    const archive = command !== "/done";
    const pendingCommand = strongestBoundaryCommand(
      command,
      existing?.content,
      persisted?.message.content,
    );
    const hasActiveTurn =
      process !== undefined &&
      (process.state.type === "in-turn" ||
        process.state.type === "waiting-input" ||
        process.isRetainingProviderWork());

    if (persisted || (process && (existing || hasActiveTurn))) {
      const timestamp =
        existing?.timestamp ??
        persisted?.message.timestamp ??
        new Date().toISOString();
      const tempId =
        existing?.tempId ??
        persisted?.message.uuid ??
        `ya-done-${randomUUID()}`;
      // A live process's own count wins over a persisted one, which may have
      // been recorded by an earlier process whose turn numbering ended with it.
      const userTurnVersion =
        existing?.userTurnVersion ??
        process?.userTurnVersion ??
        persisted?.userTurnVersion;
      if (userTurnVersion === undefined) {
        throw new Error("Pending session boundary has no user-turn version");
      }
      const boundaryMessage = syntheticDoneMessage(
        tempId,
        timestamp,
        pendingCommand,
      );
      await this.persistPendingDone(
        sessionId,
        boundaryMessage,
        userTurnVersion,
        archive,
      );
      if (!process) {
        this.options.requestMaintenanceSweep();
        return { message: boundaryMessage, paused: true, queued: true };
      }
      const pending = process.queueYaCommand("done", {
        content: pendingCommand,
        tempId,
        timestamp,
        userTurnVersion,
      });
      this.pauseLiveProcess(process);

      if (process.state.type === "idle" && !process.isRetainingProviderWork()) {
        const completed = await this.finalizePendingDoneLocked(process);
        if (completed) {
          return { message: completed, paused: true, queued: false };
        }
      }

      return {
        message: syntheticDoneMessage(
          pending.tempId,
          pending.timestamp,
          normalizeBoundaryCommand(pending.content),
        ),
        paused: true,
        queued: true,
      };
    }

    const timestamp = new Date().toISOString();
    const uuid = `ya-done-${randomUUID()}`;
    const message = syntheticDoneMessage(uuid, timestamp, command);
    if (archive) {
      await metadata.recordSyntheticDone(sessionId, message, {
        archived: true,
      });
    } else {
      await metadata.recordSyntheticDone(sessionId, message);
    }
    if (process) {
      this.pauseLiveProcess(process);
    } else {
      this.options.requestMaintenanceSweep();
    }
    await this.options.notificationService?.markSeen(
      sessionId,
      timestamp,
      uuid,
    );
    return { message, paused: true, queued: false };
  }

  async finalizePendingDone(
    process: Process,
  ): Promise<DurableSyntheticDoneMessage | null> {
    return this.runSessionOperation(process.sessionId, () =>
      this.finalizePendingDoneLocked(process),
    );
  }

  private async finalizePendingDoneLocked(
    process: Process,
  ): Promise<DurableSyntheticDoneMessage | null> {
    const pending = process.beginPendingYaCommandCompletion("done");
    if (!pending) {
      return null;
    }

    const metadata = this.options.sessionMetadataService;
    if (!metadata) {
      process.releasePendingYaCommandCompletion(pending.tempId);
      return null;
    }

    const timestamp = pending.timestamp;
    const command = normalizeBoundaryCommand(pending.content);
    const message = syntheticDoneMessage(pending.tempId, timestamp, command);
    try {
      if (command !== "/done") {
        await metadata.recordSyntheticDone(process.sessionId, message, {
          archived: true,
        });
      } else {
        await metadata.recordSyntheticDone(process.sessionId, message);
      }
      this.pauseLiveProcess(process);
      await this.options.notificationService?.markSeen(
        process.sessionId,
        timestamp,
        pending.tempId,
      );
      if (process.userTurnVersion > pending.userTurnVersion) {
        await metadata.updateMetadata(process.sessionId, {
          automationPausedUntilUserTurn: false,
        });
        process.resumeRecapsAfterUserTurn();
        process.handleAutomationPauseChanged();
        this.options.requestMaintenanceSweep();
      }
    } catch (error) {
      process.releasePendingYaCommandCompletion(pending.tempId);
      getLogger().warn(
        {
          event: "pending_done_finalize_failed",
          sessionId: process.sessionId,
          processId: process.id,
          projectId: process.projectId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Failed to finalize queued session boundary",
      );
      return null;
    }

    process.completePendingYaCommand(pending.tempId);
    return message;
  }

  private async finalizePendingDoneWithoutProcessLocked(
    sessionId: string,
  ): Promise<DurableSyntheticDoneMessage | null> {
    const pending =
      this.options.sessionMetadataService?.getMetadata(
        sessionId,
      )?.pendingSyntheticDone;
    if (!pending) return null;

    const command = normalizeBoundaryCommand(pending.message.content);
    const message = syntheticDoneMessage(
      pending.message.uuid,
      pending.message.timestamp,
      command,
    );
    const metadata = this.requireMetadata();
    if (command !== "/done") {
      await metadata.recordSyntheticDone(sessionId, message, {
        archived: true,
      });
    } else {
      await metadata.recordSyntheticDone(sessionId, message);
    }
    await this.options.notificationService?.markSeen(
      sessionId,
      message.timestamp,
      message.uuid,
    );
    this.options.requestMaintenanceSweep();
    return message;
  }

  async pauseSessionAutomation(sessionId: string): Promise<void> {
    const process = this.options.getProcessForSession(sessionId);
    if (process) {
      this.pauseLiveProcess(process);
      return;
    }
    this.options.requestMaintenanceSweep();
  }

  resumeAfterUserTurn(process: Process): void {
    if (!this.isAutomationPausedUntilUserTurn(process.sessionId)) {
      return;
    }
    void this.options.sessionMetadataService
      ?.updateMetadata(process.sessionId, {
        automationPausedUntilUserTurn: false,
      })
      .then(() => {
        process.handleAutomationPauseChanged();
        this.options.requestMaintenanceSweep();
      })
      .catch((error) => {
        getLogger().warn(
          {
            event: "session_automation_resume_persistence_failed",
            sessionId: process.sessionId,
            processId: process.id,
            projectId: process.projectId,
            error: error instanceof Error ? error.message : String(error),
          },
          "Failed to clear session automation pause",
        );
      });
  }

  private async runSessionOperation<T>(
    sessionId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous =
      this.sessionOperationTails.get(sessionId) ?? Promise.resolve();
    let release: () => void = () => {};
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.sessionOperationTails.set(sessionId, tail);

    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.sessionOperationTails.get(sessionId) === tail) {
        this.sessionOperationTails.delete(sessionId);
      }
    }
  }

  private requireMetadata(): SessionMetadataService {
    const metadata = this.options.sessionMetadataService;
    if (!metadata) {
      throw new Error("Session metadata service unavailable");
    }
    return metadata;
  }

  private async persistPendingDone(
    sessionId: string,
    message: DurableSyntheticDoneMessage,
    userTurnVersion: number,
    archived: boolean,
  ): Promise<void> {
    await this.requireMetadata().updateMetadata(sessionId, {
      automationPausedUntilUserTurn: true,
      pendingSyntheticDone: { message, userTurnVersion },
      ...(archived ? { archived: true } : {}),
    });
  }

  private pauseLiveProcess(process: Process): void {
    process.pauseRecapsUntilUserTurn();
    this.options.cancelInFlightForkedRecap(process);
    process.handleAutomationPauseChanged();
    this.options.requestMaintenanceSweep();
  }
}

function normalizeBoundaryCommand(
  command: string,
): SyntheticSessionBoundaryCommand {
  if (command === "/terminate") return "/terminate";
  if (command === "/archive") return "/archive";
  return "/done";
}

function strongestBoundaryCommand(
  ...commands: (string | undefined)[]
): SyntheticSessionBoundaryCommand {
  if (commands.includes("/terminate")) return "/terminate";
  if (commands.includes("/archive")) return "/archive";
  return "/done";
}
