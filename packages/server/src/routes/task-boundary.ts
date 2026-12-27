import {
  isYaSessionId,
  type TaskBoundary,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import type { Context } from "hono";
import { actingUsername, principalFor } from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { UserMessage } from "../sdk/types.js";
import { routerSelectionFromBinding } from "../services/AgentAuthRouter.js";
import { createSessionLaunchSettings } from "../sessions/session-launch-settings.js";
import { persistedSandboxNetworkFirewall } from "../sessions/session-sandbox-inheritance.js";
import type { AuthorizeSessionCreation } from "../sessions/session-creation-authority.js";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import {
  isPreparingInput,
  whilePreparingInput,
} from "../supervisor/input-preparation.js";
import type { ModelSettings } from "../supervisor/model-settings.js";
import { requireNewTaskIdle } from "../supervisor/new-task-compaction.js";
import type { SessionLaunchOptions } from "../supervisor/session-launch-contract.js";
import {
  savedWorktreeOwner,
  worktreeFolderOwner,
} from "../supervisor/creation-worktree.js";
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
  /** Repeated when a fresh session launches, which may be after a wait. */
  authorizeFolder?: AuthorizeSessionCreation;
  onStarted?: (process: Process) => void;
  /** A fresh session that was queued did not start. */
  onFailed?: SessionLaunchOptions["onFailed"];
  allowClear: boolean;
  sendLive?: (message: UserMessage) => Promise<Process | undefined>;
}

/** The provider may have received the prompt before launch confirmation failed. */
export class TaskLaunchUncertain extends Error {
  constructor(readonly sessionId?: string) {
    super(
      "Fresh session launch was not confirmed. Inspect the session list before retrying.",
    );
  }
}

/** `queueId` marks a fresh session still waiting: it has not started. */
export type TaskDelivery = (
  target: TaskTarget,
) => Promise<{ sessionId: string; process?: Process; queueId?: string }>;

export async function submitWebTask(
  c: Context,
  deps: {
    supervisor: Supervisor;
    sessionMetadataService?: SessionMetadataService;
    userUsageService?: UserUsageService;
  },
  rewind: TaskRewind,
  input: Omit<TaskTarget, "authorize" | "allowClear" | "task"> & {
    task: TaskBoundary | { error: string };
  },
  serverTimestamp: number,
) {
  const { task } = input;
  if ("error" in task) return c.json({ error: task.error }, 400);
  if (task.action === "clear" && principalFor(c).kind === "limited")
    return c.json(
      { error: "This session grant does not allow clearing or rewinding." },
      403,
    );
  try {
    const { sessionId, process } = await taskDelivery(
      deps.supervisor,
      deps.sessionMetadataService,
      rewind,
    )({
      ...input,
      task,
      allowClear: true,
      sendLive: async (message) => {
        const result = await deps.supervisor.queueMessageToSession(
          input.sessionId,
          input.projectPath,
          message,
          message.mode,
          input.settings,
        );
        if (!result.success) throw new Error(result.error);
        return result.process;
      },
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
  const { sessionId, projectPath, projectId, live, settings, authorize } =
    target;
  const saved = metadata?.getMetadata(sessionId);
  const providerName =
    live?.provider ?? settings.providerName ?? saved?.provider;
  if (!providerName || saved?.executor)
    throw new Error("Cannot resolve the source session's launch settings.");
  const launch = createSessionLaunchSettings({
    sessionMetadataService: metadata,
  }).buildSuccessorLaunch({
    sessionId,
    sourceMetadata: saved,
    sourceProvider: providerName,
    providerName,
    sandboxLevel: saved?.sandboxLevel ?? "none",
    sandboxNetworkFirewall: persistedSandboxNetworkFirewall(saved),
    request: {
      model:
        settings.requestedModel ??
        settings.model ??
        live?.requestedModel ??
        saved?.effectiveLaunchSettings?.requestedModel ??
        saved?.requestedModel ??
        live?.model,
      permissionMode: message.mode ?? live?.permissionMode,
      recapMode: saved?.recapMode,
    },
  });
  const api = message.metadata?.apiSubmissionId;
  let accepted: string | undefined;
  const { folder } = sessionLaunchPlace(metadata, sessionId, projectPath);
  const started = await supervisor
    .startSession(
      folder,
      message,
      launch.permissionMode,
      {
        ...launch.settings,
        ...(settings.thinking !== undefined || settings.effort !== undefined
          ? { thinking: settings.thinking, effort: settings.effort }
          : {}),
        serviceTier: settings.serviceTier ?? launch.settings.serviceTier,
        permissions: settings.permissions,
        globalInstructions: settings.globalInstructions,
        ...(saved?.routerBinding &&
          routerSelectionFromBinding(saved.routerBinding)),
      },
      {
        projectId,
        ...(saved?.worktreePath === folder ? { worktreePath: folder } : {}),
        requireProviderSessionId: true,
        // Without a link, the source's own creation says whose worktree it is.
        // `projectId` does not: the source may have been moved since.
        worktreeOwner: worktreeFolderOwner(
          metadata,
          folder,
          savedWorktreeOwner(
            isYaSessionId(sessionId)
              ? metadata?.creations?.getForSession(sessionId)?.request
              : undefined,
            folder,
          ),
        ),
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
          authorize: async (creation) => {
            await target.authorizeFolder?.(creation);
            authorize();
          },
          onAccepted: (creation) => {
            accepted = creation.sessionId;
          },
        },
        onStarted: (_id, process) => target.onStarted?.(process),
        onFailed: target.onFailed,
      },
    )
    .catch(() => {
      throw new TaskLaunchUncertain(accepted);
    });
  if ("error" in started)
    throw new Error("No worker is available for a fresh session.");
  if ("queued" in started) {
    if (!accepted)
      throw new Error("The new session has no confirmed identity.");
    return { sessionId: accepted, queueId: started.queueId };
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
    if (task.action === "clear" && !target.allowClear)
      throw new Error(
        "Clearing or rewinding requires local session management access.",
      );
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
      const configure = process === live && target.sendLive;
      if (!configure) await process.primeSupportedCommandsForMessage(message);
      authorize();
      if (owner() !== process || process.configurationHeld)
        throw new Error("The session changed before delivery.");
      requireNewTaskIdle(process, intent);
      if (configure) return { sessionId, process: await configure(message) };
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
      // A no-op cut can leave the original worker alive. For a real cut
      // activate it ourselves, refusing a competing resume via stopped().
      const current = live && owner() === live ? live : await activate();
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
