import type { ProjectScanner } from "../projects/scanner.js";
import { checkTaskIdle, type TaskRewind } from "./task-boundary.js";
import {
  createSessionRewindCommands,
  type SessionRewindDeps,
} from "./session-rewind-command.js";

interface TaskRewindDeps extends SessionRewindDeps {
  scanner: Pick<ProjectScanner, "getOrCreateProject">;
}

function refused(message: string, status = 409): never {
  throw Object.assign(new Error(message), { status });
}

/** Arm a numbered /clear for the next resume. The caller owns the prompt. */
export function createTaskRewind(
  deps: TaskRewindDeps,
  { runRewindCommand } = createSessionRewindCommands(deps),
): TaskRewind {
  return async (sessionId, projectId, turn, authorize) => {
    if (!Number.isSafeInteger(turn) || turn < 1)
      refused("A numbered rewind requires a positive turn", 400);
    if (!deps.sessionMetadataService)
      refused("Session metadata service unavailable");
    const original = deps.supervisor.getProcessForSession(sessionId);
    const state = original?.state;
    const intent = original?.inputIntentVersion;
    const pending =
      deps.sessionMetadataService.getPendingRewind(sessionId)?.recordId;
    const check = (stage: "stop" | "record") => {
      authorize();
      const live = deps.supervisor.getProcessForSession(sessionId);
      if (
        live !== (stage === "stop" ? original : undefined) ||
        (live &&
          (live.state !== state || live.inputIntentVersion !== intent)) ||
        deps.sessionMetadataService?.getPendingRewind(sessionId)?.recordId !==
          pending ||
        deps.supervisor
          .getQueueInfo()
          .some(
            (entry) =>
              entry.type === "resume-session" && entry.sessionId === sessionId,
          ) ||
        deps.externalTracker?.isExternal(sessionId) ||
        deps.clearloopService?.isRunning(sessionId)
      )
        refused("The session changed while preparing the rewind");
      if (live) checkTaskIdle(live);
    };
    check("stop");
    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) refused("Project not found", 404);
    check("stop");
    const result = await runRewindCommand({
      project,
      projectId,
      sessionId,
      target: { turnIndex: turn },
      action: { name: "clear", beforeMutation: check },
    });
    if (!result.ok) refused(result.error, result.status);
    if ("rewind" in result && !result.rewind.record) check("stop");
  };
}
