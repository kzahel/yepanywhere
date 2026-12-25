import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { QueueFullResponse } from "../supervisor/session-launch-contract.js";
import type { QueuedResponse } from "../supervisor/WorkerQueue.js";

/** What a Supervisor start or resume answered. */
export type LaunchResult = Process | QueuedResponse | QueueFullResponse;

/** A launch that will not run: the queue was full, or it could not start now. */
export interface RefusedLaunch {
  kind: "refused";
  error: string;
  maxQueueSize?: number;
}

export interface StartedLaunch {
  kind: "started";
  process: Process;
}

/** A launch once the caller's queue policy is applied. */
export type LaunchOutcome =
  | StartedLaunch
  | { kind: "queued"; queued: QueuedResponse }
  | RefusedLaunch;

/**
 * What the caller does with a launch the Supervisor queued for a free
 * worker. A send or new session can wait for one. A replacement or helper
 * that must start now cancels the queued request and is refused with
 * `notStartedError`: restart leaves the old process running rather than
 * replace it later, and the fork-summary job, which tracks the target's
 * process so a cancel can stop it, fails instead.
 */
export type QueuedLaunchPolicy = WaitWhenQueued | CancelWhenQueued;
interface WaitWhenQueued {
  whenQueued: "wait";
}
interface CancelWhenQueued {
  whenQueued: "cancel";
  supervisor: Pick<Supervisor, "cancelQueuedRequest">;
  notStartedError: string;
}

/** The one reading of a Supervisor start or resume result. */
export function settleLaunch(
  result: LaunchResult,
  policy: WaitWhenQueued,
): LaunchOutcome;
export function settleLaunch(
  result: LaunchResult,
  policy: CancelWhenQueued,
): StartedLaunch | RefusedLaunch;
export function settleLaunch(
  result: LaunchResult,
  policy: QueuedLaunchPolicy,
): LaunchOutcome {
  if (isQueueFullLaunch(result)) {
    return {
      kind: "refused",
      error: "Queue is full",
      maxQueueSize: result.maxQueueSize,
    };
  }
  if (isQueuedLaunch(result)) {
    if (policy.whenQueued === "wait") return { kind: "queued", queued: result };
    policy.supervisor.cancelQueuedRequest(result.queueId);
    return { kind: "refused", error: policy.notStartedError };
  }
  return { kind: "started", process: result };
}

/** Whether the Supervisor queued a launch for a free worker. */
export function isQueuedLaunch(result: object): result is QueuedResponse {
  return "queued" in result && result.queued === true;
}

/** Whether the Supervisor refused a launch because its queue is full. */
export function isQueueFullLaunch(result: object): result is QueueFullResponse {
  return "error" in result && result.error === "queue_full";
}
