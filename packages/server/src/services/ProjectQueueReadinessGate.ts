import { type UrlProjectId, fromUrlProjectId } from "@yep-anywhere/shared";
import {
  ProjectQueueReadinessCheck,
  type ProjectQueueReadinessCommand,
} from "./ProjectQueueReadinessCheck.js";

export const MIN_READINESS_POLL_MS = 10_000;
const UNCHECKED_BLOCKER = "Waiting for readiness check";

interface ReadinessSnapshot {
  commandKey: string;
  checkedAtMs: number;
  blocker: string | null;
  quietSinceMs?: number;
}

/**
 * What one readiness check settled to. `stopped` and `stale` checks say
 * nothing about the project: the queue stopped, or the command changed or was
 * aborted, while the check ran.
 */
export type ProjectQueueReadinessOutcome =
  | { state: "stopped" | "stale" | "blocked" }
  | { state: "clear"; quietSinceMs: number };

type CurrentReadinessCommand = ProjectQueueReadinessCommand | null | undefined;

export function readinessCommandKey(command: CurrentReadinessCommand): string {
  return JSON.stringify(command ?? null);
}

/**
 * The last readiness answer of each project with Project Queue backlog, and
 * the checks running now. The scheduler forgets a project once its queue holds
 * nothing to dispatch.
 */
export class ProjectQueueReadinessGate {
  private readonly check = new ProjectQueueReadinessCheck();
  private readonly snapshots = new Map<UrlProjectId, ReadinessSnapshot>();
  private readonly controllers = new Map<UrlProjectId, AbortController>();

  constructor(private readonly getCommand: () => CurrentReadinessCommand) {}

  /** Why `command` holds the project, or null when its last check passed. */
  blocker(
    projectId: UrlProjectId,
    command: ProjectQueueReadinessCommand,
  ): string | null {
    const snapshot = this.snapshots.get(projectId);
    return snapshot?.commandKey === readinessCommandKey(command)
      ? snapshot.blocker
      : UNCHECKED_BLOCKER;
  }

  /** How long an automatic check must still wait after the previous one. */
  nextPollDelayMs(projectId: UrlProjectId): number {
    const snapshot = this.snapshots.get(projectId);
    return snapshot
      ? Math.max(0, snapshot.checkedAtMs + MIN_READINESS_POLL_MS - Date.now())
      : 0;
  }

  /** Project activity ends the quiet window a passing check began. */
  restartQuietWindow(projectId: UrlProjectId): void {
    const snapshot = this.snapshots.get(projectId);
    if (snapshot) snapshot.quietSinceMs = undefined;
  }

  async run(
    projectId: UrlProjectId,
    command: ProjectQueueReadinessCommand,
    isStopped: () => boolean,
  ): Promise<ProjectQueueReadinessOutcome> {
    const commandKey = readinessCommandKey(command);
    const previous = this.snapshots.get(projectId);
    const controller = new AbortController();
    this.controllers.set(projectId, controller);
    try {
      const checkedAtMs = Date.now();
      this.snapshots.set(projectId, {
        commandKey,
        checkedAtMs,
        blocker: previous?.blocker ?? UNCHECKED_BLOCKER,
        quietSinceMs: previous?.quietSinceMs,
      });
      const blocker = await this.check.run(
        command,
        fromUrlProjectId(projectId),
        controller.signal,
      );
      if (isStopped()) return { state: "stopped" };
      if (
        controller.signal.aborted ||
        commandKey !== readinessCommandKey(this.getCommand())
      ) {
        return { state: "stale" };
      }
      if (blocker !== null) {
        this.snapshots.set(projectId, { commandKey, checkedAtMs, blocker });
        return { state: "blocked" };
      }
      const stayedClear =
        previous?.commandKey === commandKey && previous.blocker === null;
      const quietSinceMs =
        (stayedClear
          ? this.snapshots.get(projectId)?.quietSinceMs
          : undefined) ?? Date.now();
      this.snapshots.set(projectId, {
        commandKey,
        checkedAtMs,
        blocker,
        quietSinceMs,
      });
      return { state: "clear", quietSinceMs };
    } finally {
      this.controllers.delete(projectId);
    }
  }

  abort(projectId: UrlProjectId): void {
    this.controllers.get(projectId)?.abort();
  }

  /** The command changed: no saved answer or running check applies to it. */
  commandChanged(): void {
    this.abortAll();
    for (const snapshot of this.snapshots.values()) {
      snapshot.commandKey = "";
      snapshot.quietSinceMs = undefined;
    }
  }

  forget(projectId: UrlProjectId): void {
    this.snapshots.delete(projectId);
  }

  /** Stop every check. A run already past its check may still save an answer. */
  async stop(): Promise<void> {
    this.abortAll();
    await this.check.dispose();
  }

  clear(): void {
    this.snapshots.clear();
  }

  private abortAll(): void {
    for (const controller of this.controllers.values()) controller.abort();
  }
}
