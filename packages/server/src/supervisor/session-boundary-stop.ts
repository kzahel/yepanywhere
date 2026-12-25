import type { ResumeExemptionResult } from "../sessions/resume-exemption.js";
import type {
  SessionDoneCoordinator,
  SessionDoneResult,
} from "./SessionDoneCoordinator.js";
import type { SupervisorOptions } from "./supervisor-options.js";
import type { ProcessAbortResult } from "./types.js";
import type { SyntheticSessionBoundaryCommand } from "@yep-anywhere/shared";

interface SessionBoundaryStopHost
  extends Pick<SupervisorOptions, "sessionMetadataService"> {
  sessionDone: Pick<SessionDoneCoordinator, "requestSessionBoundaryForStop">;
  disableSessionAutoResume(sessionId: string): Promise<ResumeExemptionResult>;
  abortSessionWithVerification(
    sessionId: string,
  ): Promise<ProcessAbortResult | null>;
}

export type SessionBoundaryStopResult = SessionDoneResult & {
  termination: ProcessAbortResult | null;
  resumeExemption?: ResumeExemptionResult;
};

/** Commit a synthetic session boundary, then stop the session's process. */
export async function requestSessionBoundaryAndAbort(
  host: SessionBoundaryStopHost,
  sessionId: string,
  command: SyntheticSessionBoundaryCommand = "/done",
): Promise<SessionBoundaryStopResult> {
  let boundary: SessionDoneResult;
  try {
    boundary = await host.sessionDone.requestSessionBoundaryForStop(
      sessionId,
      command,
    );
  } catch (error) {
    // Once the pending boundary is durable, stop still owns process cleanup
    // even if transcript promotion or read-state persistence failed.
    const hasDurableBoundary =
      host.sessionMetadataService?.getMetadata(sessionId)
        ?.pendingSyntheticDone !== undefined;
    if (hasDurableBoundary) {
      try {
        await stopBoundaryProcess(host, sessionId, command);
      } catch (shutdownError) {
        throw new AggregateError(
          [error, shutdownError],
          `Failed to finalize and stop ${command} for session ${sessionId}`,
        );
      }
    }
    throw error;
  }
  const { termination, resumeExemption } = await stopBoundaryProcess(
    host,
    sessionId,
    command,
  );
  return {
    message: boundary.message,
    paused: true,
    queued: false,
    termination,
    ...(resumeExemption ? { resumeExemption } : {}),
  };
}

async function stopBoundaryProcess(
  host: SessionBoundaryStopHost,
  sessionId: string,
  command: SyntheticSessionBoundaryCommand,
): Promise<{
  termination: ProcessAbortResult | null;
  resumeExemption?: ResumeExemptionResult;
}> {
  let resumeExemption: ResumeExemptionResult | undefined;
  if (command === "/terminate") {
    try {
      resumeExemption = await host.disableSessionAutoResume(sessionId);
    } catch (error) {
      resumeExemption = {
        heartbeatDisabled: false,
        autoResumeDisabled: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
  const termination = await host.abortSessionWithVerification(sessionId);
  return {
    termination,
    ...(resumeExemption ? { resumeExemption } : {}),
  };
}

export async function disableSessionAutoResume(
  host: Pick<SessionBoundaryStopHost, "sessionMetadataService">,
  sessionId: string,
): Promise<ResumeExemptionResult> {
  const metadata = host.sessionMetadataService;
  if (!metadata) {
    throw new Error("Session metadata service is unavailable");
  }
  await metadata.updateMetadata(sessionId, {
    autoResumeDisabled: true,
    // A deliberate prompt ends Done without revoking the cold-start ban.
    automationPausedUntilUserTurn: true,
  });
  return {
    heartbeatDisabled: false,
    autoResumeDisabled: true,
  };
}
