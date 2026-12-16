import type { UrlProjectId } from "@yep-anywhere/shared";
import { getLogger } from "../logging/logger.js";
import { ProviderMemoryCapacityError } from "../sdk/providers/provider-memory-budget.mjs";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import type { AuthorizeSessionCreation } from "../sessions/session-creation-authority.js";
import type { CreationAttemptFence } from "../sessions/SessionCreationStore.js";
import type { EventBus } from "../watcher/EventBus.js";
import type { Process } from "./Process.js";
import type {
  ModelSettings,
  SessionActivationCoordinator,
} from "./SessionActivationCoordinator.js";
import { encodeProjectId } from "./types.js";
import {
  isQueueFullError,
  type QueuedResponse,
  type QueueFullError,
  type WorkerQueue,
} from "./WorkerQueue.js";

type StartWorker = (
  projectPath: string,
  projectId: UrlProjectId,
  message: UserMessage,
  sessionId?: string,
  permissionMode?: PermissionMode,
  modelSettings?: ModelSettings,
  retryProviderStartupFailure?: boolean,
  requireProviderSessionId?: boolean,
) => Promise<Process>;

export async function resumeColdWorker(
  sessionId: string,
  projectPath: string,
  message: UserMessage,
  permissionMode: PermissionMode | undefined,
  modelSettings: ModelSettings | undefined,
  launchOptions: { requireProviderSessionId?: boolean } | undefined,
  deps: {
    queue: WorkerQueue;
    activation: Pick<
      SessionActivationCoordinator,
      "waitForActivation" | "startActivation"
    >;
    isAtCapacity: () => boolean;
    findPreemptableWorker: () => Process | undefined;
    preemptWorker: (process: Process) => Promise<void>;
    startSession: StartWorker;
    settleProviderSessionId: (
      process: Process,
      sessionId: string,
    ) => Promise<void>;
    retry: () => Promise<Process | QueuedResponse | QueueFullError>;
  },
): Promise<Process | QueuedResponse | QueueFullError> {
  // Check if there's already a queued request for this session
  const existingQueued = deps.queue.findBySessionId(sessionId);
  if (existingQueued) {
    // Already queued - return current position
    const position = deps.queue.getPosition(existingQueued.id);
    return {
      queued: true,
      queueId: existingQueued.id,
      position: position ?? 1,
    };
  }

  const projectId = encodeProjectId(projectPath);

  if (deps.isAtCapacity() && !deps.findPreemptableWorker()) {
    const result = deps.queue.enqueue({
      type: "resume-session",
      projectPath,
      projectId,
      sessionId,
      message,
      permissionMode,
      modelSettings,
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

  if (await deps.activation.waitForActivation(sessionId)) {
    return deps.retry();
  }

  return deps.activation.startActivation(sessionId, async () => {
    if (deps.isAtCapacity()) {
      const preemptable = deps.findPreemptableWorker();
      if (preemptable) {
        await deps.preemptWorker(preemptable);
      } else {
        throw new Error(
          "Cannot resume: server is at worker capacity and no idle process can be preempted",
        );
      }
    }

    const process = await deps.startSession(
      projectPath,
      projectId,
      message,
      sessionId,
      permissionMode,
      modelSettings,
    );

    if (launchOptions?.requireProviderSessionId) {
      await deps.settleProviderSessionId(process, sessionId);
    }
    return process;
  });
}

export async function processWorkerLaunchQueue(deps: {
  queue: WorkerQueue;
  eventBus?: EventBus;
  isAtCreationCapacity: () => boolean;
  dispatchSavedSession: (
    fence: CreationAttemptFence,
    authorize: AuthorizeSessionCreation,
  ) => Promise<Process>;
  startSession: StartWorker;
  retryableFailure: abstract new (cause: unknown) => Error;
}): Promise<void> {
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
      } else if (request.type === "new-session") {
        const result = await deps.startSession(
          request.projectPath,
          request.projectId,
          request.message,
          undefined,
          request.permissionMode,
          request.modelSettings,
          request.retryProviderStartupFailure,
          request.requireProviderSessionId,
        );
        process = result;
      } else {
        const result = await deps.startSession(
          request.projectPath,
          request.projectId,
          request.message,
          request.sessionId,
          request.permissionMode,
          request.modelSettings,
          false,
          false,
        );
        process = result;
      }

      deps.eventBus?.emit({
        type: "queue-request-removed",
        queueId: request.id,
        sessionId: request.sessionId,
        reason: "started",
        timestamp: new Date().toISOString(),
      });

      request.resolve({ status: "started", processId: process.id });
      try {
        await request.onStarted?.(process.sessionId, process);
      } catch (error) {
        getLogger().warn(
          {
            event: "queued_session_started_callback_failed",
            sessionId: process.sessionId,
            processId: process.id,
            projectId: request.projectId,
            queueId: request.id,
            error: error instanceof Error ? error.message : String(error),
          },
          "Queued session started but its association callback failed",
        );
      }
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
        const failureCallback =
          error instanceof deps.retryableFailure && !request.creationFence
            ? request.onRetryableFailure
            : request.onFailed;
        if (error instanceof ProviderMemoryCapacityError)
          await failureCallback?.(reason, error);
        else await failureCallback?.(reason);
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
