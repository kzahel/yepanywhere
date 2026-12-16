import { ALL_PROVIDERS, type UrlProjectId } from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import { ProviderMemoryCapacityError } from "../sdk/providers/provider-memory-budget.mjs";
import { hasHostedProviderRuntime } from "../sdk/providers/provider-runtime-host.js";
import {
  assertProviderExecutable,
  RetiredProviderError,
} from "../sdk/providers/retired-provider.js";
import type { UserMessage } from "../sdk/types.js";
import {
  RouterRefusedBeforeProvider,
  RouterUnavailable,
} from "../services/agent-auth-router-control.js";
import type { Process } from "../supervisor/Process.js";
import {
  SessionMessageRejectedError,
  type Supervisor,
} from "../supervisor/Supervisor.js";
import {
  assertStoppedResume,
  ResumeWorkerCapacityError,
  RetryableSessionLaunchError,
  SessionAlreadyRunningError,
} from "../supervisor/session-worker-launches.js";
import {
  ClaudeExecutableUnavailable,
  ProviderStartupUnavailable,
} from "../supervisor/provider-launch-admission.js";
import { CoreApiError } from "./errors.js";
import { prepareInputAttachments } from "./input-attachments.js";
import type {
  NativeResumeRequest,
  SessionCommandOwner,
} from "./session-commands.js";

class ResumeAdmissionError extends Error {}

function resumeFailure(
  error: unknown,
): Parameters<NativeResumeRequest["failed"]>[1] {
  if (error instanceof SessionAlreadyRunningError)
    return { code: "session_already_running", message: error.message };
  if (
    error instanceof ResumeAdmissionError ||
    error instanceof ResumeWorkerCapacityError
  )
    return { code: "admission_rejected", message: error.message };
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
  if (error instanceof RetiredProviderError)
    return {
      code: "retired_provider",
      message: "This session's provider has been retired.",
    };
  if (error instanceof RouterUnavailable) {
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
  if (error instanceof RetryableSessionLaunchError)
    return {
      code: "startup-unavailable",
      message: "The provider could not confirm startup for the saved session.",
    };
}

export function nativeSessionResume(
  deps: {
    supervisor: Pick<Supervisor, "getProcessForSession"> &
      Partial<Pick<Supervisor, "getQueueInfo" | "resumeSession">>;
    sessionMetadataService?: Pick<SessionMetadataService, "getMetadata"> &
      Partial<Pick<SessionMetadataService, "getProvider">>;
    attachmentStoragePolicy?: ProjectStoragePolicy;
    projectDirectoryExists?: (path: string) => Promise<boolean>;
    globalInstructions: () => string | undefined;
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
    if (hasHostedProviderRuntime(id)) throw new SessionAlreadyRunningError();
    assertStoppedResume(
      supervisor.getProcessForSession(id),
      getQueueInfo().some(
        (request) =>
          request.type === "resume-session" && request.sessionId === id,
      ),
    );
  };

  return {
    checkResume(id) {
      try {
        checkStopped(id);
      } catch (error) {
        if (error instanceof SessionAlreadyRunningError)
          throw new CoreApiError("session_already_running", error.message, 409);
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
        // A startup/identity failure can occur after the provider has received
        // the prompt. Keep its attachment references in that case.
        if (
          !handedToSupervisor ||
          (failure &&
            !(error instanceof RetryableSessionLaunchError) &&
            (!(error instanceof RouterUnavailable) ||
              error instanceof RouterRefusedBeforeProvider))
        ) {
          try {
            await prepared?.discard();
          } finally {
            failed(error, failure);
          }
        } else {
          failed(error, failure);
        }
      };
      try {
        authorize();
        checkStopped(session.id);
        const metadata = deps.sessionMetadataService?.getMetadata(session.id);
        const savedProvider =
          deps.sessionMetadataService?.getProvider?.(session.id) ??
          session.provider;
        assertProviderExecutable(savedProvider);
        const provider = ALL_PROVIDERS.find((id) => id === savedProvider);
        if (!provider || !configuredProviders.includes(provider))
          throw new ResumeAdmissionError(
            "The session's saved provider is not configured on this server.",
          );
        const workingPath = metadata?.sandboxProjectPath ?? project.path;
        const directoryExists = deps.projectDirectoryExists;
        const authorizeResume = async () => {
          authorize();
          if (
            directoryExists &&
            (!(await directoryExists(project.path)) ||
              (workingPath !== project.path &&
                !(await directoryExists(workingPath))))
          )
            throw new ResumeAdmissionError(
              "The session's project directory no longer exists on this server.",
            );
          authorize();
          if (hasHostedProviderRuntime(session.id))
            throw new SessionAlreadyRunningError();
          const current = deps.sessionMetadataService?.getMetadata(session.id);
          if (current?.executor)
            throw new ResumeAdmissionError(
              "SSH executors were removed. This session cannot resume locally.",
            );
          if (
            current?.workingProjectId &&
            current.workingProjectId !== session.projectId
          )
            throw new ResumeAdmissionError(
              "The session's working project changed before resume.",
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
              workingPath,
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
              error instanceof SessionAlreadyRunningError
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
            projectId: project.id as UrlProjectId,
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
            onFailed: (_reason, error) =>
              fail(
                error ??
                  new ResumeAdmissionError(
                    "The queued resume was cancelled before launch.",
                  ),
              ),
            onRetryableFailure: (_reason, error) =>
              fail(error ?? new RetryableSessionLaunchError(undefined)),
          },
        );
        if ("error" in result) throw new ResumeWorkerCapacityError();
        if ("queued" in result) return { queueId: result.queueId };
      } catch (error) {
        await fail(error);
      }
    },
  };
}
