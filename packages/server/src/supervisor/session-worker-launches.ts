import type { UrlProjectId } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import { ProviderMemoryCapacityError } from "../sdk/providers/provider-memory-budget.mjs";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import type { AuthorizeSessionCreation } from "../sessions/session-creation-authority.js";
import type { CreationAttemptFence } from "../sessions/SessionCreationStore.js";
import type { EventBus } from "../watcher/EventBus.js";
import type { Process } from "./Process.js";
import type { SessionActivationCoordinator } from "./SessionActivationCoordinator.js";
import { encodeProjectId } from "./types.js";
import {
  isQueueFullError,
  type QueuedRequest,
  type QueuedResponse,
  type WorkerLaunchOptions,
  type QueueFullError,
  type WorkerQueue,
} from "./WorkerQueue.js";
import type { ModelSettings } from "./model-settings.js";

type StartWorker = (
  projectPath: string,
  projectId: UrlProjectId,
  message: UserMessage,
  sessionId?: string,
  permissionMode?: PermissionMode,
  modelSettings?: ModelSettings,
  retryProviderStartupFailure?: boolean,
  requireProviderSessionId?: boolean,
  /** Rechecked before spawning, however long memory admission waited. */
  authorizeResume?: () => void | Promise<void>,
) => Promise<Process>;

export class RetryableSessionLaunchError extends Error {
  override readonly cause: unknown;

  constructor(cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(`Provider session startup did not settle: ${detail}`);
    this.name = "RetryableSessionLaunchError";
    this.cause = cause;
  }
}

/** Marks a failed required start as retryable; a memory refusal keeps its type. */
export async function settleProviderStart<T>(
  start: Promise<T>,
  required: boolean,
): Promise<T> {
  try {
    return await start;
  } catch (error) {
    if (required && !(error instanceof ProviderMemoryCapacityError)) {
      throw new RetryableSessionLaunchError(error);
    }
    throw error;
  }
}

export class ResumeSessionConflictError extends Error {
  constructor(
    readonly code:
      | "session_already_running"
      | "session_not_ready" = "session_already_running",
  ) {
    super(
      code === "session_not_ready"
        ? "The previous provider's shutdown is still unverified. Wait for it to settle before resuming."
        : "Session is already running; send follow-up prompts through createInput",
    );
  }
}

export class ResumeWorkerCapacityError extends Error {
  constructor() {
    super("No worker is available to resume the session.");
  }
}

export function assertStoppedResume(
  process: Process | undefined,
  queued = false,
) {
  if (process?.isTerminated && process.hasUnverifiedProviderOwnership)
    throw new ResumeSessionConflictError("session_not_ready");
  if (queued || (process && !process.isTerminated))
    throw new ResumeSessionConflictError();
}

interface ResumeWorkerDeps {
  queue: WorkerQueue;
  activation: Pick<
    SessionActivationCoordinator,
    "hasActivation" | "waitForActivation" | "startActivation"
  >;
  getProcessForSession: (sessionId: string) => Process | undefined;
  startSession: StartWorker;
  settleProviderSessionId: (
    process: Process,
    sessionId: string,
  ) => Promise<void>;
}

type ResumeWorkerRequest = Pick<
  QueuedRequest,
  "projectPath" | "projectId" | "message" | "permissionMode" | "modelSettings"
> &
  WorkerLaunchOptions & { sessionId: string };

async function startResumeWorker(
  request: ResumeWorkerRequest,
  deps: ResumeWorkerDeps,
) {
  const { sessionId, authorizeResume } = request;
  if (authorizeResume) {
    await authorizeResume();
    assertStoppedResume(
      deps.getProcessForSession(sessionId),
      Boolean(deps.queue.findBySessionId(sessionId)),
    );
  }
  const process = await deps.startSession(
    request.projectPath,
    request.projectId,
    request.message,
    sessionId,
    request.permissionMode,
    request.modelSettings,
    request.retryProviderStartupFailure,
    undefined,
    authorizeResume,
  );
  if (request.requireProviderSessionId)
    await deps.settleProviderSessionId(process, sessionId);
  return process;
}

function notifyResumeFailure(options: WorkerLaunchOptions, error: unknown) {
  const reason = error instanceof Error ? error.message : String(error);
  const callback =
    error instanceof RetryableSessionLaunchError
      ? (options.onRetryableFailure ?? options.onFailed)
      : options.onFailed;
  return callback?.(reason, error);
}

export async function resumeColdWorker(
  sessionId: string,
  projectPath: string,
  message: UserMessage,
  permissionMode: PermissionMode | undefined,
  modelSettings: ModelSettings | undefined,
  launchOptions:
    | (WorkerLaunchOptions & { projectId?: UrlProjectId })
    | undefined,
  deps: ResumeWorkerDeps & {
    isAtCapacity: () => boolean;
    findPreemptableWorker: () => Process | undefined;
    preemptWorker: (process: Process) => Promise<void>;
    retry: () => Promise<Process | QueuedResponse | QueueFullError>;
  },
): Promise<Process | QueuedResponse | QueueFullError> {
  // Check if there's already a queued request for this session
  const existingQueued = deps.queue.findBySessionId(sessionId);
  const mustWait = () => deps.isAtCapacity() && !deps.findPreemptableWorker();
  if (launchOptions?.neverQueue && (existingQueued || mustWait()))
    throw new Error("Every worker is busy");
  if (existingQueued) {
    if (launchOptions?.authorizeResume) throw new ResumeSessionConflictError();
    const position = deps.queue.getPosition(existingQueued.id);
    return {
      queued: true,
      queueId: existingQueued.id,
      position: position ?? 1,
    };
  }

  const request = {
    ...launchOptions,
    projectPath,
    projectId: launchOptions?.projectId ?? encodeProjectId(projectPath),
    sessionId,
    message,
    permissionMode,
    modelSettings,
  };

  if (request.authorizeResume) {
    assertStoppedResume(
      deps.getProcessForSession(sessionId),
      deps.activation.hasActivation(sessionId),
    );
  }

  if (mustWait()) {
    const result = deps.queue.enqueue({
      type: "resume-session",
      ...request,
    });
    if (isQueueFullError(result)) {
      return result;
    }
    return {
      queued: true,
      queueId: result.queueId,
      position: result.position,
    };
  }

  if (
    !request.authorizeResume &&
    ((await deps.activation.waitForActivation(sessionId)) ||
      deps.activation.hasActivation(sessionId))
  ) {
    return deps.retry();
  }

  try {
    const process = await deps.activation.startActivation(
      sessionId,
      async () => {
        if (deps.isAtCapacity()) {
          const preemptable = deps.findPreemptableWorker();
          if (preemptable) {
            await deps.preemptWorker(preemptable);
          } else {
            throw new ResumeWorkerCapacityError();
          }
        }
        return startResumeWorker(request, deps);
      },
    );
    await notifyLaunchStarted(request, process, request.projectId);
    return process;
  } catch (error) {
    if (launchOptions) await notifyResumeFailure(launchOptions, error);
    throw error;
  }
}

async function notifyLaunchStarted(
  request: WorkerLaunchOptions,
  process: Process,
  projectId: UrlProjectId,
  queueId?: string,
) {
  try {
    await request.onStarted?.(process.sessionId, process);
  } catch (error) {
    getLogger().warn(
      {
        event: queueId
          ? "queued_session_started_callback_failed"
          : "session_started_callback_failed",
        sessionId: process.sessionId,
        processId: process.id,
        projectId,
        queueId,
        error: error instanceof Error ? error.message : String(error),
      },
      "Session started but its association callback failed",
    );
  }
}

export async function processWorkerLaunchQueue(
  deps: ResumeWorkerDeps & {
    eventBus?: EventBus;
    isAtCreationCapacity: () => boolean;
    dispatchSavedSession: (
      fence: CreationAttemptFence,
      authorize: AuthorizeSessionCreation,
    ) => Promise<Process>;
  },
): Promise<void> {
  while (!deps.queue.isEmpty && !deps.isAtCreationCapacity()) {
    const request = deps.queue.dequeue();
    if (!request) break;

    try {
      let process: Process;

      if (request.creationFence) {
        if (!request.authorizeCreation)
          throw new Error("Queued creation lacks current authority");
        process = await deps.dispatchSavedSession(
          request.creationFence,
          request.authorizeCreation,
        );
      } else if (request.type === "resume-session" && request.sessionId) {
        const sessionId = request.sessionId;
        while (deps.activation.hasActivation(sessionId))
          await deps.activation.waitForActivation(sessionId);
        assertStoppedResume(deps.getProcessForSession(sessionId));
        process = await deps.activation.startActivation(sessionId, () =>
          startResumeWorker({ ...request, sessionId }, deps),
        );
      } else {
        process = await deps.startSession(
          request.projectPath,
          request.projectId,
          request.message,
          undefined,
          request.permissionMode,
          request.modelSettings,
          request.retryProviderStartupFailure,
          request.requireProviderSessionId,
        );
      }

      deps.eventBus?.emit({
        type: "queue-request-removed",
        queueId: request.id,
        sessionId: request.sessionId,
        reason: "started",
        timestamp: new Date().toISOString(),
      });

      request.resolve({ status: "started", processId: process.id });
      await notifyLaunchStarted(
        request,
        process,
        request.projectId,
        request.id,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      deps.eventBus?.emit({
        type: "queue-request-removed",
        queueId: request.id,
        sessionId: request.sessionId,
        reason: "cancelled",
        timestamp: new Date().toISOString(),
      });
      request.resolve({ status: "cancelled", reason });
      try {
        if (request.type === "resume-session") {
          await notifyResumeFailure(request, error);
        } else {
          const failureCallback =
            error instanceof RetryableSessionLaunchError &&
            !request.creationFence
              ? request.onRetryableFailure
              : request.onFailed;
          if (error instanceof ProviderMemoryCapacityError)
            await failureCallback?.(reason, error);
          else await failureCallback?.(reason);
        }
      } catch (callbackError) {
        getLogger().warn(
          {
            event: "queued_session_failed_callback_failed",
            projectId: request.projectId,
            queueId: request.id,
            error:
              callbackError instanceof Error
                ? callbackError.message
                : String(callbackError),
          },
          "Queued session failed and its failure callback also failed",
        );
      }
    }
  }
}
