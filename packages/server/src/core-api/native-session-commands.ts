import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { nativeSessionResume } from "./native-session-resume.js";
import { nativeSessionControl } from "./native-session-control.js";
import type { SessionCreationStore } from "../sessions/SessionCreationStore.js";
import {
  thinkingOptionToConfig,
  hasTaskBoundary,
  type UrlProjectId,
} from "@yep-anywhere/shared";
import type { WorktreeFoldPolicy } from "../projects/project-worktree-links.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Process } from "../supervisor/Process.js";
import type { SessionCommandOwner } from "./session-commands.js";
import { CoreApiError } from "./errors.js";
import { authorizeCreation, WorktreeUnavailable } from "./worktree-target.js";
import {
  nativeSessionInputs,
  type NativeSessionInputDeps,
} from "./native-session-inputs.js";
import {
  type AgentAuthRouter,
  type RouterBindingRef,
  routerSelectionFromBinding,
} from "../services/AgentAuthRouter.js";
import {
  prepareSessionRouterAccountSwitch,
  SessionRouterSwitchError,
} from "../services/session-router-account-switch.js";
import { routerAccountSwitchResult } from "./router-account-switch-contracts.js";
import { supportsAarRouting } from "./selection-contracts.js";

type SessionStart = SessionCommandOwner["start"];
type CreateRequest = Parameters<SessionStart>[1];
type CreateReceipt = Parameters<SessionStart>[2];
type LaunchRejection = Extract<
  Awaited<ReturnType<SessionStart>>,
  { rejected: true }
>;
type CallerLaunch = { routerBinding?: RouterBindingRef; model?: string };

/**
 * The model a launch runs and the router binding it takes from its caller,
 * unless the request names its own router selection or asks for Direct.
 */
function callerRouting(
  request: CreateRequest,
  receipt: CreateReceipt,
  explicitRouter: boolean,
  callerLaunch: (sessionId: string) => CallerLaunch | undefined,
): LaunchRejection | { routed?: RouterBindingRef; model?: string } {
  const callerId =
    receipt.creator.principal.kind === "peer"
      ? undefined
      : (receipt.creator.sessionId ?? undefined);
  const caller =
    callerId && supportsAarRouting(request.provider)
      ? callerLaunch(callerId)
      : undefined;
  const routed =
    explicitRouter || request.routing === "direct"
      ? undefined
      : caller?.routerBinding;
  const requested = request.model === "default" ? undefined : request.model;
  if (!routed) return { model: requested };
  if (routed.provider !== request.provider) {
    const binding = routed.poolName
      ? `The caller uses the "${routed.poolName}" pool for ${routed.provider}.`
      : `The caller has a ${routed.provider} router binding.`;
    const routerOption = ` To use the router, specify a ${request.provider} pool (routerPoolId) or account (routerAccountId) and a model.`;
    return {
      rejected: true,
      message: `${binding} To start ${request.provider}, set routing to "direct".${routerOption}`,
    };
  }
  const model = requested ?? caller?.model;
  if (!model)
    return {
      rejected: true,
      message:
        "Name a model: a session started from a router session needs one its router account offers.",
    };
  return { routed, model };
}

function launchRouterSelection(
  request: CreateRequest,
  explicitRouter: boolean,
  routed: RouterBindingRef | undefined,
) {
  if (explicitRouter)
    return {
      routerId: request.routerId,
      routerPoolId: request.routerPoolId,
      routerAccountId: request.routerAccountId,
      routerPolicy: request.routerPolicy,
      routerClaudeAiConnectors: request.routerClaudeAiConnectors,
      routerAllowCredits: request.routerAllowCredits,
      routerSessionSize: request.routerSessionSize,
    };
  if (!routed) return {};
  // The caller's account carries over; its owner's connectors do not.
  const { routerClaudeAiConnectors: _, ...selection } =
    routerSelectionFromBinding(routed);
  return selection;
}

/** Uses incumbent native ownership. Monitoring is shared per process, not caller. */
export function nativeSessionCommandOwner(
  deps: Omit<
    NativeSessionInputDeps,
    "supervisor" | "sessionMetadataService"
  > & {
    sessionMetadataService?: Pick<SessionMetadataService, "getMetadata"> &
      Partial<Pick<SessionMetadataService, "getProvider">>;
    supervisor: Pick<
      Supervisor,
      "startSession" | "getAllProcesses" | "getProcessForSession"
    > &
      Partial<
        Pick<
          Supervisor,
          | "interruptProcess"
          | "abortProcessWithVerification"
          | "abortSessionWithVerification"
          | "pauseRecapsUntilUserTurn"
          | "getQueueInfo"
          | "resumeSession"
        >
      >;
    agentAuthRouter?: AgentAuthRouter;
    dataDir?: string;
    approvalAuditEnabled?: () => boolean;
    globalInstructions: () => string | undefined;
    creations?: SessionCreationStore;
    callerLaunch?: (sessionId: string) => CallerLaunch | undefined;
    /**
     * Whether a catalog project's directory still exists. The catalog keeps a
     * project while its transcripts remain, after the directory is gone.
     */
    projectDirectoryExists?: (path: string) => Promise<boolean>;
    /** Access rules a saved worktree must still pass when it is resumed. */
    mayFoldWorktree?: WorktreeFoldPolicy;
    /** Remembers whose worktree a folder is, once a session runs in it. */
    recordWorktree?: (
      worktreePath: string,
      ownerPath: string,
    ) => Promise<unknown>;
  },
): SessionCommandOwner {
  type Watch = {
    pending: Map<string, { consumed: () => void; ended: () => void }>;
    release: () => void;
  };
  const watches = new Map<Process, Watch>();
  let pending = 0;
  const watch = (
    process: Process,
    id: string,
    consumed: () => void,
    ended: () => void,
  ) => {
    if (process.hasConsumedApiInput(id)) {
      consumed();
      return () => {};
    }
    if (process.isTerminated) {
      ended();
      return () => {};
    }
    if (watches.get(process)?.pending.has(id)) return () => {};
    if (pending >= 1024 || (!watches.has(process) && watches.size >= 128))
      throw new CoreApiError(
        "command_capacity",
        "Native input observation capacity reached",
        503,
      );
    let current = watches.get(process);
    if (!current) {
      const entry: Watch = { pending: new Map(), release: () => {} };
      const take = (id: string) => {
        const target = entry.pending.get(id);
        if (!target) return;
        entry.pending.delete(id);
        pending--;
        if (!entry.pending.size) entry.release();
        target.consumed();
      };
      const unsubscribeInput = process.observeApiInputConsumed(take);
      const unsubscribeCancelled = process.observeApiInputCancelled((id) => {
        const target = entry.pending.get(id);
        if (!target) return;
        entry.pending.delete(id);
        pending--;
        if (!entry.pending.size) entry.release();
        target.ended();
      });
      const unsubscribeState = process.subscribe((event) => {
        if (
          (event.type === "state-change" &&
            event.state.type === "terminated") ||
          event.type === "terminated" ||
          event.type === "complete"
        ) {
          const targets = [...entry.pending.values()];
          pending -= entry.pending.size;
          entry.pending.clear();
          entry.release();
          for (const target of targets) target.ended();
        }
      });
      entry.release = () => {
        unsubscribeInput();
        unsubscribeCancelled();
        unsubscribeState();
        if (watches.get(process) === entry) watches.delete(process);
      };
      watches.set(process, entry);
      current = entry;
    }
    const acquired = current;
    if (acquired.pending.has(id)) return () => {};
    acquired.pending.set(id, { consumed, ended });
    pending++;
    return () => {
      if (acquired.pending.delete(id)) pending--;
      if (!acquired.pending.size) acquired.release();
    };
  };
  const control = nativeSessionControl(deps);
  const inputs = nativeSessionInputs(deps);
  return {
    ...control,
    ...nativeSessionResume(deps, watch),
    prepareRouterAccountSwitch(id, target) {
      const { agentAuthRouter, supervisor } = deps;
      const abort = supervisor.abortSessionWithVerification?.bind(supervisor);
      if (!agentAuthRouter?.metadata || !abort)
        throw new CoreApiError(
          "router_unavailable",
          "Session account switching is unavailable",
          503,
        );
      try {
        const execute = prepareSessionRouterAccountSwitch(
          agentAuthRouter,
          () => ({
            getProcessForSession: (id) => supervisor.getProcessForSession(id),
            abortSessionWithVerification: abort,
          }),
          id,
          target,
        );
        return async () => routerAccountSwitchResult.parse(await execute());
      } catch (error) {
        if (
          error instanceof SessionRouterSwitchError &&
          error.code === "session_not_found"
        )
          throw new CoreApiError("session_not_found", error.message, 404);
        throw error;
      }
    },
    prepareControl(id, operation, pendingRequestId, response) {
      return operation === "cancelInput"
        ? inputs.prepareCancel(id, pendingRequestId ?? "")
        : control.prepareControl!(id, operation, pendingRequestId, response);
    },
    checkInput: inputs.check,
    inputs: inputs.list,
    close() {
      inputs.close();
      for (const entry of watches.values()) entry.release();
      watches.clear();
      pending = 0;
    },
    canSend(id) {
      const process = deps.supervisor.getProcessForSession(id);
      return Boolean(process && !process.isTerminated);
    },
    async send(
      id,
      request,
      receipt,
      consumed,
      ended,
      progress = () => {},
      admissible,
      attachments,
    ) {
      const process = deps.supervisor.getProcessForSession(id);
      if (!process || process.isTerminated) return { accepted: false };
      // Compaction reports its outcome through the queue, not input consumption.
      const release =
        request.type === "prompt" && !hasTaskBoundary(request.text)
          ? watch(process, receipt.id, consumed, ended)
          : () => {};
      try {
        const result = await inputs.admit(
          process,
          request,
          receipt,
          (patch) => {
            // Input that left the queue undelivered can no longer be consumed.
            if (
              patch.delivery === "cancelled" ||
              patch.delivery === "uncertain"
            )
              release();
            progress(patch);
          },
          admissible,
          attachments,
          (target) => {
            try {
              watch(target, receipt.id, consumed, ended);
            } catch {
              ended();
            }
          },
        );
        if (!result.accepted) release();
        return result;
      } catch (error) {
        release();
        throw error;
      }
    },
    async recover(receipt, consumed, ended) {
      const saved =
        receipt.kind === "createSession"
          ? deps.creations?.get({ kind: "superuser" }, receipt.id)
          : undefined;
      if (
        saved &&
        !saved.deleted &&
        saved.request?.input?.nativeReceiptId === receipt.id &&
        saved.initialInputId === receipt.id &&
        saved.attempt.delivery === "consumed"
      )
        return { sessionId: saved.sessionId, consumed: true };
      const bound = receipt.sessionId
        ? deps.supervisor.getProcessForSession(receipt.sessionId)
        : undefined;
      if (receipt.sessionId && !bound) return;
      const processes = bound ? [bound] : deps.supervisor.getAllProcesses();
      if (processes.length > 256) return;
      // Inherited transcript UUIDs are not proof of this process's admission.
      const candidates = processes.filter(
        (process) =>
          !process.isTerminated &&
          (process.hasConsumedApiInput(receipt.id) ||
            process.hasAcceptedApiInput(receipt.id)),
      );
      if (candidates.length !== 1) return;
      const process = candidates[0]!;
      if (consumed && ended) watch(process, receipt.id, consumed, ended);
      return {
        sessionId: process.sessionId,
        consumed: process.hasConsumedApiInput(receipt.id),
      };
    },
    async start(
      project,
      request,
      receipt,
      settled,
      failed,
      consumed = () => {},
      admitted = () => {},
      authorize = async () => {},
      attachments,
    ) {
      const thinking = request.thinking
        ? thinkingOptionToConfig(request.thinking)
        : { thinking: undefined, effort: undefined };
      const explicitRouter = Boolean(
        request.routerPoolId || request.routerAccountId,
      );
      const selection = callerRouting(
        request,
        receipt,
        explicitRouter,
        (sessionId) => deps.callerLaunch?.(sessionId),
      );
      if ("rejected" in selection) return selection;
      const { routed, model } = selection;
      // A forwarded request must not name files on this server.
      if (
        request.bootInstructions &&
        "path" in request.bootInstructions &&
        receipt.creator.principal.kind === "peer"
      )
        return {
          rejected: true,
          message:
            "bootInstructions.path is available only to local callers; send the instructions as text",
        };
      const { worktreePath } = request;
      const folder = worktreePath ?? project.path;
      // No provider can start here; a refusal, not an uncertain launch.
      if (
        deps.projectDirectoryExists &&
        !(await deps.projectDirectoryExists(folder))
      ) {
        if (worktreePath !== undefined) {
          const { code, message } = new WorktreeUnavailable(worktreePath);
          return { rejected: true, code, message };
        }
        return {
          rejected: true,
          message: `The project's directory no longer exists on this server: ${folder}`,
        };
      }
      // The router has no default model; say so here, in v0's terms, before
      // its own refusal reaches the receipt worded for the settings UI.
      if (explicitRouter && !model)
        return {
          rejected: true,
          message:
            "Name a model: a router pool or account needs a model id from its selection catalog.",
        };
      if (attachments || worktreePath !== undefined) await authorize();
      const result = await deps.supervisor.startSession(
        folder,
        {
          text: request.prompt,
          uuid: receipt.id,
          tempId: receipt.id,
          metadata: {
            apiSubmissionId: receipt.id,
            origin: "coordination",
            sourceSessionId:
              receipt.creator.principal.kind === "peer"
                ? undefined
                : (receipt.creator.sessionId ?? undefined),
            serverReceivedAt: receipt.createdAt,
          },
        },
        request.permissionMode,
        {
          providerName: request.provider,
          model,
          requestedModel: request.model ?? model,
          ...thinking,
          ...launchRouterSelection(request, explicitRouter, routed),
          serviceTier: request.serviceTier,
          apiClient: request.apiClient,
          title: request.title,
          labels: request.labels,
          inboxVisibility: request.inboxVisibility,
          bootInstructions: request.bootInstructions ?? undefined,
          globalInstructions: deps.globalInstructions(),
          recapMode: "off",
          promptSuggestionMode: "off",
        },
        {
          projectId: project.id as UrlProjectId,
          worktreePath,
          creation: {
            requestId: receipt.id,
            nativeReceiptId: receipt.id,
            idleTimeoutSeconds: request.idleTimeoutSeconds,
            ...(attachments
              ? { attachments: { files: attachments, authorize } }
              : {}),
            context: {
              owner: { kind: "superuser" },
              source: { kind: "request", provenance: { surface: "api" } },
            },
            authorize: authorizeCreation(authorize),
            onAccepted: (saved) => admitted(saved.sessionId),
          },
          requireProviderSessionId: true,
          onStarted: async (id, process) => {
            settled(id);
            try {
              watch(process, receipt.id, consumed, failed);
            } catch {
              failed();
            }
            if (worktreePath !== undefined)
              await deps.recordWorktree?.(worktreePath, project.path);
          },
          onFailed: (reason, error) => failed(error ?? reason),
          onRetryableFailure: failed,
        },
      );
      if ("error" in result) return { rejected: true };
      if ("queued" in result) return { queueId: result.queueId };
      return { sessionId: result.sessionId };
    },
  };
}
