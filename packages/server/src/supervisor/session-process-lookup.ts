import type { Process } from "./Process.js";
import type { ProcessAbortResult } from "./types.js";

/** Finds the live process that owns a session, if one is running. */
export interface SessionProcessLookup {
  getProcessForSession(sessionId: string): Process | undefined;
}

/** What moving a session to another router account needs from its owner. */
export interface SessionSwitchSupervisorPort extends SessionProcessLookup {
  /** Stops the session's process and reports whether it exited. */
  abortSessionWithVerification(
    sessionId: string,
  ): Promise<ProcessAbortResult | null>;
}
