import {
  ALL_PROVIDERS,
  isYaSessionId,
  parseTaskBoundary,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import {
  type TaskDelivery,
  TaskLaunchUncertain,
} from "../routes/task-boundary.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { decodeProjectId } from "../projects/paths.js";
import type { WorktreeFoldPolicy } from "../projects/project-worktree-links.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import { ProviderMemoryCapacityError } from "../sdk/providers/provider-memory-budget.mjs";
import { hasHostedProviderRuntime } from "../sdk/providers/provider-runtime-host.js";
import {
  assertProviderSupported,
  UnsupportedProviderError,
} from "../sdk/providers/unsupported-provider.js";
import type { UserMessage } from "../sdk/types.js";
import { RouterRefusedBeforeProvider } from "../services/agent-auth-router-control.js";
import type { SessionCreationStore } from "../sessions/SessionCreationStore.js";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { SessionMessageRejectedError } from "../supervisor/session-launch-contract.js";
import {
  assertStoppedResume,
  ResumeWorkerCapacityError,
  RetryableSessionLaunchError,
  ResumeSessionConflictError,
} from "../supervisor/session-worker-launches.js";
import {
  ClaudeExecutableUnavailable,
  ProviderStartupUnavailable,
} from "../supervisor/provider-launch-admission.js";
import {
  currentListedProjectId,
  sessionLaunchPlace,
  type SessionLaunchFolderSource,
} from "../supervisor/session-launch-folder.js";
import { CoreApiError } from "./errors.js";
import { prepareInputAttachments } from "./input-attachments.js";
import type {
  NativeResumeRequest,
  SessionCommandOwner,
} from "./session-commands.js";
import {
  assertWorktreeTarget,
  authorizeCreation,
  WorktreeUnavailable,
} from "./worktree-target.js";

class ResumeAdmissionError extends Error {}

function resumeFailure(
  error: unknown,
): Parameters<NativeResumeRequest["failed"]>[1] {
  if (error instanceof ResumeSessionConflictError)
    return { code: error.code, message: error.message };
  if (
    error instanceof ResumeAdmissionError ||
    error instanceof ResumeWorkerCapacityError
  )
    return { code: "admission_rejected", message: error.message };
  if (error instanceof WorktreeUnavailable)
    return { code: error.code, message: error.message };
  if (
    error instanceof CoreApiError &&
    ["forbidden", "unauthorized", "controller_unavailable"].includes(error.code)
  )
    return {
      code: error.code,
      message: "Session resume authority is no longer active.",
    };
  if (error instanceof ProviderMemoryCapacityError)
    return {
      code: error.outcome,
      message:
        "Provider launch was refused because memory capacity is unavailable.",
    };
  if (error instanceof ClaudeExecutableUnavailable)
    return {
      code: error.outcome,
      message:
        "The Claude Code executable is unavailable. Check its installation and permissions.",
    };
  if (error instanceof ProviderStartupUnavailable)
    return {
      code: error.outcome,
      message:
        "The saved provider is unavailable. Check its installation and sign-in.",
    };
  if (error instanceof UnsupportedProviderError)
    return {
      code: "retired_provider",
      message: "This session's provider has been retired.",
    };
  if (error instanceof RouterRefusedBeforeProvider) {
    if (error.code === "credits-required")
      return {
        code: "credits_required",
        message: "The pinned account requires credits to continue.",
      };
    if (error.loginRequired)
      return {
        code: "login_required",
        message:
          "Sign in to the pinned account in Agent Auth Router and retry.",
      };
    if (
      error.status >= 500 ||
      ["unavailable", "revoked", "unsafe-socket"].includes(error.code)
    )
      return {
        code: "router_unavailable",
        message: "Check the Agent Auth Router connection and retry.",
      };
    return {
      code: "router_refused",
      message:
        "Agent Auth Router refused the resume. Check the session's current account and model.",
    };
  }
  if (error instanceof SessionMessageRejectedError)
    return {
      code: "admission_rejected",
      message: "The session could not accept the resume prompt.",
    };
  return undefined;
}

export function nativeSessionResume(
  deps: {
    supervisor: Pick<Supervisor, "getProcessForSession"> &
      Partial<Pick<Supervisor, "getQueueInfo" | "resumeSession">>;
    sessionMetadataService?: SessionLaunchFolderSource &
      Partial<Pick<SessionMetadataService, "getProvider">>;
    attachmentStoragePolicy?: ProjectStoragePolicy;
    projectDirectoryExists?: (path: string) => Promise<boolean>;
    creations?: Pick<SessionCreationStore, "getForSession">;
    mayFoldWorktree?: WorktreeFoldPolicy;
    globalInstructions: () => string | undefined;
    taskDelivery?: TaskDelivery;
  },
  watch: (
    process: Process,
    id: string,
    consumed: () => void,
    ended: () => void,
  ) => unknown,
): Pick<SessionCommandOwner, "checkResume" | "resume"> {
  const { supervisor } = deps;
  if (!supervisor.resumeSession || !supervisor.getQueueInfo) return {};
  const resumeSession = supervisor.resumeSession.bind(supervisor);
  const getQueueInfo = supervisor.getQueueInfo.bind(supervisor);
  const checkStopped = (id: string) => {
    assertStoppedResume(
      supervisor.getProcessForSession(id),
      getQueueInfo().some(
        (request) =>
          request.type === "resume-session" && request.sessionId === id,
      ),
    );
    if (hasHostedProviderRuntime(id)) throw new ResumeSessionConflictError();
  };

  return {
    checkResume(id) {
      try {
        checkStopped(id);
      } catch (error) {
        if (error instanceof ResumeSessionConflictError)
          throw new CoreApiError(error.code, error.message, 409);
        throw error;
      }
    },
    async resume({
      project,
      session,
      request,
      receipt,
      authorize,
      attachments,
      configuredProviders,
      started,
      failed,
      consumed,
      ended,
    }) {
      let prepared: Awaited<ReturnType<typeof prepareInputAttachments>>;
      let handedToSupervisor = false;
      let failureReported = false;
      const fail = async (error: unknown) => {
        if (failureReported) return;
        failureReported = true;
        const failure = resumeFailure(error);
        // A provider may already have received these file references when
        // startup confirmation fails or the router pin changes during launch.
        try {
          if (!handedToSupervisor || failure) await prepared?.discard();
        } finally {
          failed(error, failure);
        }
      };
      const failedInQueue = (_reason: string, error?: unknown) =>
        fail(
          error ??
            new ResumeAdmissionError(
              "The queued resume was cancelled before launch.",
            ),
        );
      try {
        authorize();
        checkStopped(session.id);
        const savedProvider =
          deps.sessionMetadataService?.getProvider?.(session.id) ??
          session.provider;
        assertProviderSupported(savedProvider);
        const provider = ALL_PROVIDERS.find((id) => id === savedProvider);
        if (!provider || !configuredProviders.includes(provider))
          throw new ResumeAdmissionError(
            "The session's saved provider is not configured on this server.",
          );
        const launchPlace = () =>
          sessionLaunchPlace(
            deps.sessionMetadataService,
            session.id,
            project.path,
          );
        const { folder: launchFolder, projectId: launchProjectId } =
          launchPlace();
        const directoryExists = deps.projectDirectoryExists;
        // The session names its project itself, so no link that changed shows
        // that this folder has stopped being the project's worktree.
        const authorizeWorktree = async () => {
          if (
            launchFolder === project.path ||
            !deps.sessionMetadataService?.getMetadata(session.id)?.worktreePath
          )
            return;
          const created = isYaSessionId(session.id)
            ? deps.creations?.getForSession(session.id)?.request
            : undefined;
          // Filed under another project since, it still runs in the worktree
          // of the one it was created in.
          const owner =
            created?.worktreePath === launchFolder
              ? decodeProjectId(created.projectId)
              : project.path;
          await assertWorktreeTarget(owner, launchFolder, deps.mayFoldWorktree);
        };
        const authorizeResume = async () => {
          authorize();
          if (directoryExists && !(await directoryExists(launchFolder)))
            throw new ResumeAdmissionError(
              `The session's directory no longer exists on this server (project-folder-missing): ${launchFolder}. Its history is still available. Restore the directory to continue here.`,
            );
          await authorizeWorktree();
          authorize();
          checkStopped(session.id);
          const current = deps.sessionMetadataService?.getMetadata(session.id);
          if (current?.executor)
            throw new ResumeAdmissionError(
              "SSH executors were removed. This session cannot resume locally.",
            );
          // The caller was authorized for this project. While a resume waits,
          // a worktree can come to belong to another one, or to none.
          if (
            currentListedProjectId(
              deps.sessionMetadataService,
              session.id,
              session.projectId as UrlProjectId,
            ) !== session.projectId
          )
            throw new ResumeAdmissionError(
              "The session's working project changed before resume.",
            );
          if (launchPlace().folder !== launchFolder)
            throw new ResumeAdmissionError(
              "The session's working directory changed before resume.",
            );
        };
        await authorizeResume();
        checkStopped(session.id);
        if (attachments) {
          const policy = deps.attachmentStoragePolicy;
          if (!policy)
            throw new ResumeAdmissionError(
              "Session attachment storage is unavailable.",
            );
          try {
            prepared = await prepareInputAttachments(
              attachments,
              launchFolder,
              session.id,
              policy,
              () => {
                authorize();
                checkStopped(session.id);
                return true;
              },
            );
          } catch (error) {
            if (
              error instanceof CoreApiError ||
              error instanceof ResumeSessionConflictError
            )
              throw error;
            throw new ResumeAdmissionError(
              "Could not prepare the session's attachments.",
            );
          }
        }
        authorize();
        checkStopped(session.id);
        const message: UserMessage = {
          text: request.prompt,
          uuid: receipt.id,
          tempId: receipt.id,
          attachments: prepared?.attachments,
          metadata: {
            apiSubmissionId: receipt.id,
            origin: "coordination",
            sourceSessionId:
              receipt.creator.principal.kind === "peer"
                ? undefined
                : (receipt.creator.sessionId ?? undefined),
            serverReceivedAt: receipt.createdAt,
          },
        };
        const task = parseTaskBoundary(request.prompt);
        if (task) {
          if ("error" in task) throw new ResumeAdmissionError(task.error);
          if (!deps.taskDelivery)
            throw new ResumeAdmissionError("Task boundary unavailable");
          await authorizeResume();
          try {
            const result = await deps.taskDelivery({
              sessionId: session.id,
              projectPath: project.path,
              projectId: project.id as UrlProjectId,
              settings: {
                providerName: provider,
                globalInstructions: deps.globalInstructions(),
              },
              task,
              message,
              authorize,
              authorizeFolder: authorizeCreation(authorizeWorktree),
              allowClear: receipt.creator.principal.kind === "superuser",
              onStarted: (process) => {
                started(process.sessionId);
                try {
                  watch(process, receipt.id, consumed, ended);
                } catch {
                  ended();
                }
              },
              onFailed: failedInQueue,
            });
            // Until it starts, the receipt keeps naming the cleared session.
            if (result.queueId) return { queueId: result.queueId };
            if (!result.process) started(result.sessionId);
          } catch (error) {
            if (error instanceof TaskLaunchUncertain) {
              handedToSupervisor = true;
              throw error;
            }
            throw new ResumeAdmissionError(
              error instanceof Error ? error.message : "Task boundary failed",
            );
          }
          return;
        }
        handedToSupervisor = true;
        const result = await resumeSession(
          session.id,
          project.path,
          message,
          undefined,
          {
            providerName: provider,
            globalInstructions: deps.globalInstructions(),
          },
          {
            // The process looks up the listed project from this one, so it
            // follows a worktree link that changes while it runs.
            projectId: launchProjectId,
            authorizeResume,
            requireProviderSessionId: true,
            onStarted: (sessionId, process) => {
              started(sessionId);
              try {
                watch(process, receipt.id, consumed, ended);
              } catch {
                ended();
              }
            },
            onFailed: failedInQueue,
            onRetryableFailure: (_reason, error) =>
              fail(error ?? new RetryableSessionLaunchError(undefined)),
          },
        );
        if ("error" in result) throw new ResumeWorkerCapacityError();
        if ("queued" in result) return { queueId: result.queueId };
      } catch (error) {
        await fail(error);
      }
      return undefined;
    },
  };
}
