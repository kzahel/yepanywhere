import type { TaskBoundary, UrlProjectId } from "@yep-anywhere/shared";
import type { Context } from "hono";
import { actingUsername, principalFor } from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { UserMessage } from "../sdk/types.js";
import { routerSelectionFromBinding } from "../services/AgentAuthRouter.js";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import {
  isPreparingInput,
  whilePreparingInput,
} from "../supervisor/input-preparation.js";
import type { ModelSettings } from "../supervisor/model-settings.js";
import { requireNewTaskIdle } from "../supervisor/new-task-compaction.js";
import { sessionLaunchPlace } from "../supervisor/session-launch-folder.js";

export type TaskRewind = (
  id: string,
  projectId: UrlProjectId,
  turn: number,
  authorize: () => void,
) => Promise<void>;

interface TaskTarget {
  sessionId: string;
  projectId: UrlProjectId;
  projectPath: string;
  live?: Process;
  settings: ModelSettings;
  message: UserMessage;
  task: TaskBoundary;
  authorize: () => void;
  onStarted?: (process: Process) => void;
  allowFresh: boolean;
}

export type TaskDelivery = (
  target: TaskTarget,
) => Promise<{ sessionId: string; process?: Process }>;

export async function submitWebTask(
  c: Context,
  deps: {
    supervisor: TaskSupervisor;
    sessionMetadataService?: SessionMetadataService;
    userUsageService?: UserUsageService;
  },
  rewind: TaskRewind,
  input: Omit<TaskTarget, "authorize" | "allowFresh" | "task"> & {
    task: TaskBoundary | { error: string };
  },
  serverTimestamp: number,
) {
  const { task } = input;
  if ("error" in task) return c.json({ error: task.error }, 400);
  try {
    const { sessionId, process } = await taskDelivery(
      deps.supervisor,
      deps.sessionMetadataService,
      rewind,
    )({
      ...input,
      task,
      allowFresh: principalFor(c).kind !== "limited",
      authorize: () => c.req.raw.signal.throwIfAborted(),
    });
    void deps.userUsageService?.recordTurn(actingUsername(c), task.body);
    if (sessionId !== input.sessionId)
      void deps.userUsageService?.recordSession(actingUsername(c));
    return c.json({
      sessionId,
      processId: process?.id,
      queued: true,
      serverTimestamp,
    });
  } catch (error) {
    return c.json(
      {
        error: error instanceof Error ? error.message : "Task delivery failed",
      },
      409,
    );
  }
}

type TaskSupervisor = Pick<
  Supervisor,
  | "getProcessForSession"
  | "reactivateSession"
  | "startSession"
  | "newTaskUsage"
  | "compactForNewTask"
  | "getQueueInfo"
>;

export function checkTaskIdle(process: Process) {
  if (
    isPreparingInput(process) ||
    process.configurationHeld ||
    process.isTerminated
  )
    throw new Error("Wait for this session to finish preparing input.");
  requireNewTaskIdle(process, process.inputIntentVersion);
}

function exceeds(
  { above }: TaskBoundary,
  {
    inputTokens,
    contextWindow,
  }: { inputTokens?: number; contextWindow?: number },
) {
  if (inputTokens === undefined) return false;
  return "tokens" in above
    ? inputTokens >= above.tokens
    : !!contextWindow &&
        contextWindow > 0 &&
        inputTokens * 100 >= above.percent * contextWindow;
}

/** A full clear has no provider chain entry to resume at. Like bare /clear,
 * start a new conversation in the same project, keeping the harness boot. */
async function freshTask(
  supervisor: TaskSupervisor,
  metadata: SessionMetadataService | undefined,
  target: TaskTarget,
  message: UserMessage,
) {
  if (!target.allowFresh)
    throw new Error(
      "Starting a fresh session requires session creation access.",
    );
  const { sessionId, projectPath, projectId, live, settings, authorize } =
    target;
  const saved = metadata?.getMetadata(sessionId);
  const model =
    settings.model ??
    live?.requestedModel ??
    saved?.requestedModel ??
    live?.model;
  const providerName =
    live?.provider ?? settings.providerName ?? saved?.provider;
  if (!providerName || saved?.executor)
    throw new Error("Cannot resolve the source session's launch settings.");
  const api = message.metadata?.apiSubmissionId;
  let accepted: string | undefined;
  const started = await supervisor.startSession(
    sessionLaunchPlace(metadata, sessionId, projectPath).folder,
    message,
    message.mode,
    {
      providerName,
      model,
      requestedModel: model,
      globalInstructions: settings.globalInstructions,
      bootInstructions: saved?.bootInstructions,
      sandboxLevel: saved?.sandboxLevel,
      sandboxNetworkFirewall: saved?.sandboxNetworkFirewall,
      ...(saved?.routerBinding &&
        routerSelectionFromBinding(saved.routerBinding)),
    },
    {
      projectId,
      requireProviderSessionId: true,
      creation: {
        requestId: api,
        nativeReceiptId: api,
        context: {
          owner: { kind: "superuser" },
          source: {
            kind: "request",
            provenance: { surface: api ? "api" : "web" },
          },
        },
        authorize: async () => authorize(),
        onAccepted: (creation) => {
          accepted = creation.sessionId;
        },
      },
      onStarted: (_id, process) => target.onStarted?.(process),
    },
  );
  if ("error" in started)
    throw new Error("No worker is available for a fresh session.");
  if ("queued" in started) {
    if (!accepted)
      throw new Error("The new session has no confirmed identity.");
    return { sessionId: accepted };
  }
  return { process: started, sessionId: started.sessionId };
}

/** Never park a reset in the regular queue. A concurrent prompt wins and
 * invalidates this request even if its turn ends while we await usage. */
export function taskDelivery(
  supervisor: TaskSupervisor,
  metadata: SessionMetadataService | undefined,
  rewind: TaskRewind,
): TaskDelivery {
  return async (target) => {
    const {
      sessionId,
      projectId,
      projectPath,
      task,
      authorize,
      settings,
      live,
    } = target;
    const message = { ...target.message, text: task.body };
    const owner = () => {
      const process = supervisor.getProcessForSession(sessionId);
      return process?.isTerminated ? undefined : process;
    };
    const stopped = () => {
      authorize();
      if (
        owner() ||
        supervisor
          .getQueueInfo()
          .some(
            (entry) =>
              entry.type === "resume-session" && entry.sessionId === sessionId,
          )
      )
        throw new Error("The session is already starting or running.");
    };
    const activate = async () => {
      stopped();
      return supervisor.reactivateSession(
        projectPath,
        sessionId,
        message.mode,
        settings,
        { preempt: false },
      );
    };
    const deliver = async (process: Process, intent: number) => {
      await process.primeSupportedCommandsForMessage(message);
      authorize();
      if (owner() !== process || process.configurationHeld)
        throw new Error("The session changed before delivery.");
      requireNewTaskIdle(process, intent);
      if (message.mode) process.setPermissionMode(message.mode);
      const result = process.queueMessage(message, { allowSteer: false });
      if (!result.success)
        throw new Error(result.error ?? "The session refused the new task.");
      target.onStarted?.(process);
      return { sessionId, process };
    };
    authorize();
    if (live) checkTaskIdle(live);
    else stopped();
    if (owner() !== live) throw new Error("The session owner changed.");
    const always = "tokens" in task.above && task.above.tokens === 0;
    if (task.turn) {
      await rewind(sessionId, projectId, task.turn, authorize);
      const current = owner() ?? (await activate());
      checkTaskIdle(current);
      return whilePreparingInput(current, () =>
        deliver(current, current.inputIntentVersion),
      );
    }
    if (always && task.action === "clear")
      return freshTask(supervisor, metadata, target, message);
    const process = live ?? (await activate());
    checkTaskIdle(process);
    process.noteInputIntent();
    return whilePreparingInput(process, async () => {
      const intent = process.inputIntentVersion;
      if (always || exceeds(task, await supervisor.newTaskUsage(process))) {
        authorize();
        if (owner() !== process) throw new Error("The session owner changed.");
        requireNewTaskIdle(process, intent);
        if (task.action === "clear")
          return freshTask(
            supervisor,
            metadata,
            { ...target, live: process },
            message,
          );
        await supervisor.compactForNewTask(process);
      }
      return deliver(process, intent);
    });
  };
}
