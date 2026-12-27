import {
  type ProviderName,
  HANDOFF_TARGET_CHANGED,
  isSameHandoffTarget,
  type SessionHandoffTarget,
  type SessionSandboxLevel,
  type ThinkingOption,
  type UrlProjectId,
  isUrlProjectId,
} from "@yep-anywhere/shared";
import { hostname } from "node:os";
import type { Context, Hono } from "hono";
import { getLogger } from "../logging/logger.js";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../metadata/index.js";
import { listedProjectId } from "../metadata/session-working-project.js";
import { lostWorktree } from "../core-api/worktree-target.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { createSessionCreationRequests } from "./session-creation-requests.js";
import {
  type StartSessionBody,
  hasSessionMessageContent,
  parseOptionalRestartSessionBody,
  type RestartSessionBody,
  permissionModeError,
} from "./session-launch-request.js";
import { refusedLaunchResponse } from "./session-launch-refusal.js";
import {
  type LaunchResult,
  settleLaunch,
} from "../sessions/session-launch-outcome.js";
import {
  persistLaunchMetadata,
  releaseFailedForkNumber,
  type createNewSessionRecorder,
} from "../sessions/session-launch-metadata.js";
import {
  type createSessionLaunchSettings,
  type SuccessorLaunch,
  retiredExecutorError,
} from "../sessions/session-launch-settings.js";
import {
  persistedSandboxNetworkFirewall,
  sandboxWorkingProjectPath,
} from "../sessions/session-sandbox-inheritance.js";
import { tryRestartCompact } from "../supervisor/restart-compaction.js";
import type { SDKMessage, UserMessage } from "../sdk/types.js";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { routedSessionUnsupportedMessage } from "../supervisor/routed-session-copies.js";
import {
  assertWorktreeOf,
  copiedSessionLaunch,
} from "../supervisor/creation-worktree.js";
import { successorWorktreeOwner } from "../supervisor/session-launch-folder.js";
import { ForkSettingsPersistenceError } from "../supervisor/session-copy-types.js";
import { RouterUnavailable } from "../services/AgentAuthRouter.js";
import type { Project, Session } from "../supervisor/types.js";
import {
  buildUserMessageMetadata,
  normalizeOptionalServiceTier,
} from "./session-request-helpers.js";
import {
  resolveSessionReader,
  type SessionProviderResolutionDeps,
} from "./session-provider-resolution.js";
import type { createSuccessorProjectGuard } from "./session-mutation-guards.js";
import {
  actingUsername,
  applyLimitedLaunchPolicy,
  type LimitedLaunchBody,
} from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import type { createRestartSourceSessionLoader } from "./session-restart-source.js";
import {
  buildRestartTranscript,
  deriveForkTitle,
  deriveRestartTitle,
} from "./session-restart-transcript.js";
import { buildRestartHandoff } from "./session-restart-handoff-text.js";
import {
  type RestartRequest,
  resolveRestartRequest,
} from "./session-restart-request.js";
import {
  openHandoffPlace,
  openSessionWorkProject,
} from "./session-work-project.js";

function isRestartReplacementActivity(message: SDKMessage): boolean {
  return message.type === "assistant";
}

/** Why a source cannot continue as a transcript fork, if it cannot. */
function forkSourceError(
  supervisor: Supervisor,
  requestedProvider: ProviderName | undefined,
  sourceProvider: ProviderName,
): string | undefined {
  if (requestedProvider && requestedProvider !== sourceProvider) {
    return "Fork keeps the source provider; omit provider or match the source session";
  }
  return supervisor.supportsForkSession(sourceProvider)
    ? undefined
    : `${sourceProvider} does not support transcript fork`;
}

/** Where a forked successor runs: always the source's own folder. */
async function openForkPlace(
  deps: SessionRestartRouteDeps,
  sessionId: string,
  requestedProjectId: UrlProjectId,
) {
  const work = await openSessionWorkProject(
    deps,
    sessionId,
    requestedProjectId,
  );
  if ("refusal" in work) return work;
  const metadata = deps.sessionMetadataService?.getMetadata?.(sessionId);
  const folder = sandboxWorkingProjectPath(metadata, work.project.path);
  return {
    ...work,
    folder,
    worktreeOf: successorWorktreeOwner(metadata, work.projectId, folder),
    target: undefined,
  };
}

/** A validated restart whose source session is loaded and interrupted. */
interface RestartRun {
  body: RestartSessionBody;
  request: RestartRequest;
  project: Project;
  projectId: UrlProjectId;
  sessionId: string;
  /** Where the successor runs: the source's working copy when it has one. */
  projectPath: string;
  /** The project whose worktree `projectPath` is, for a successor kept there. */
  worktreeOf: UrlProjectId | undefined;
  /** As `worktreeOf`, also when only a link records it. */
  worktreeOwner: UrlProjectId | undefined;
  handoffTarget: SessionHandoffTarget | undefined;
  originalMetadata: SessionMetadata | undefined;
  sourceSession: Session;
  sourceProvider: ProviderName;
  successor: SuccessorLaunch;
  oldProcess: Process | undefined;
  oldProcessInterrupted: boolean;
}

/** What the restart and handoff routes read from the sessions route deps. */
export interface SessionRestartRouteDeps extends SessionProviderResolutionDeps {
  supervisor: Supervisor;
  scanner: ProjectScanner;
  sessionMetadataService?: SessionMetadataService;
  userUsageService?: UserUsageService;
}

/** The sessions route factory's closures the restart and handoff routes call. */
export interface SessionRestartRouteClosures {
  buildSuccessorLaunch: ReturnType<
    typeof createSessionLaunchSettings
  >["buildSuccessorLaunch"];
  creationForRequest: ReturnType<
    typeof createSessionCreationRequests
  >["creationForRequest"];
  isRoutedSession: (sessionId: string) => boolean;
  loadRestartSourceSession: ReturnType<typeof createRestartSourceSessionLoader>;
  recordNewSession: ReturnType<typeof createNewSessionRecorder>;
  successorTarget: ReturnType<typeof createSuccessorProjectGuard>;
}

/**
 * `GET .../sessions/:sessionId/restart/handoff`, `POST .../restart` and
 * `POST .../stale-handoff`. Registered at the routes' old position in the
 * sessions route factory so route order is unchanged.
 */
export function registerSessionRestartRoutes(
  routes: Hono,
  deps: SessionRestartRouteDeps,
  closures: SessionRestartRouteClosures,
): void {
  const {
    buildSuccessorLaunch,
    creationForRequest,
    isRoutedSession,
    loadRestartSourceSession,
    recordNewSession,
    successorTarget,
  } = closures;

  const interruptOldProcessForHandoff = async (
    oldProcess: Process | undefined,
  ): Promise<boolean> => {
    if (!oldProcess) {
      return false;
    }
    try {
      const result = await deps.supervisor.interruptProcess(oldProcess.id);
      return result.success;
    } catch (error) {
      console.warn(
        `[restart] Failed to interrupt old process ${oldProcess.id}:`,
        error,
      );
      return false;
    }
  };

  const abortOldProcessAfterReplacementActivity = (
    oldProcess: Process | undefined,
    replacement: Process,
  ): boolean => {
    if (!oldProcess || oldProcess.id === replacement.id) {
      return false;
    }

    let unsubscribe: (() => void) | null = null;
    let finished = false;
    const cleanup = () => {
      if (finished) return;
      finished = true;
      unsubscribe?.();
      unsubscribe = null;
    };

    unsubscribe = replacement.subscribe((event) => {
      if (
        event.type === "message" &&
        isRestartReplacementActivity(event.message)
      ) {
        cleanup();
        void deps.supervisor.abortProcess(oldProcess.id).catch((error) => {
          console.warn(
            `[restart] Failed to abort old process ${oldProcess.id}:`,
            error,
          );
        });
        return;
      }

      if (
        event.type === "terminated" ||
        event.type === "complete" ||
        event.type === "error"
      ) {
        cleanup();
      }
    });

    return true;
  };

  /**
   * The text a handoff successor would receive. Shared by the preview route
   * and the restart itself, so the draft a user edits and the message an
   * unedited handoff sends are built the same way.
   */
  const buildHandoffText = async (params: {
    project: Project;
    projectId: UrlProjectId;
    sessionId: string;
    handoffTitle: string;
    sourceSession: Session;
    sourceProvider: ProviderName;
    oldProcess?: Process;
    sourceUrl?: string;
    projectPath: string;
    deletedWorktreePath?: string;
    purpose?: "restart" | "cold-session";
  }): Promise<string> => {
    const { transcript, omittedCount } = buildRestartTranscript(
      params.sourceSession.messages,
    );
    // The provider's reader knows where the source session's transcript lives
    // on disk; surface it so the successor can grep/read for any detail the
    // bounded summary above dropped. Best-effort — omitted when unavailable.
    const sourceReader = await resolveSessionReader({
      deps,
      project: params.project,
      sessionId: params.sessionId,
      projectId: params.projectId,
    });
    const sourceTranscriptPath =
      (sourceReader
        ? await sourceReader.reader.getSessionFilePath?.(
            sourceReader.nativeSessionId,
          )
        : undefined) ?? undefined;
    return buildRestartHandoff({
      handoffTitle: params.handoffTitle,
      sourceSession: params.sourceSession,
      sourceProvider: params.sourceProvider,
      sourceModel:
        params.oldProcess?.resolvedModel ?? params.sourceSession.model,
      sourceProcess: params.oldProcess,
      sourceUrl: params.sourceUrl,
      sourceTranscriptPath,
      sourceTranscriptHost: hostname(),
      projectPath: params.projectPath,
      deletedWorktreePath: params.deletedWorktreePath,
      omittedCount,
      transcript,
      purpose: params.purpose,
    });
  };

  // GET /api/projects/:projectId/sessions/:sessionId/restart/handoff
  // The handoff text as it stands now, so the client can offer it as an
  // editable draft. Compacts first, exactly as the handoff path does, so the
  // draft shows the boundary a real handoff would carry. Unlike the restart
  // itself this never interrupts the source process: previewing is not
  // starting, and a user who closes the dialog keeps their session running.
  routes.get(
    "/projects/:projectId/sessions/:sessionId/restart/handoff",
    async (c) => {
      const requestedProjectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");

      if (!isUrlProjectId(requestedProjectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }

      const place = await openHandoffPlace(deps, sessionId, requestedProjectId);
      if ("refusal" in place) {
        return c.json(place.refusal.body, place.refusal.status);
      }
      const { projectId, project, target } = place;

      const oldProcess = deps.supervisor.getProcessForSession(sessionId);
      const metadataProvider = deps.sessionMetadataService?.getProvider(
        sessionId,
      ) as ProviderName | undefined;
      const preferredSourceProvider =
        metadataProvider ?? oldProcess?.provider ?? project.provider;
      const compact = await tryRestartCompact(oldProcess);
      const sourceSession = await loadRestartSourceSession(
        project,
        sessionId,
        projectId,
        preferredSourceProvider,
        oldProcess,
      );
      if (!sourceSession) {
        return c.json({ error: "Session not found" }, 404);
      }

      const originalMetadata =
        deps.sessionMetadataService?.getMetadata?.(sessionId);
      const executorError = retiredExecutorError(
        deps.sessionMetadataService?.getExecutor(sessionId),
      );
      if (executorError) {
        return c.json({ error: executorError }, 400);
      }
      const handoffTitle = deriveRestartTitle({
        preferredTitle: originalMetadata?.customTitle,
        sourceSession,
      });
      const handoff = await buildHandoffText({
        project,
        projectId,
        sessionId,
        handoffTitle,
        sourceSession,
        sourceProvider: sourceSession.provider ?? preferredSourceProvider,
        oldProcess,
        sourceUrl: c.req.query("sourceUrl"),
        projectPath: place.folder,
        deletedWorktreePath: target.deletedWorktreePath,
      });

      // The compact status explains a draft that carries no compact summary
      // without making the client parse the text for one.
      return c.json({
        handoff,
        handoffTitle,
        compactStatus: compact.status,
        handoffTarget: target,
      });
    },
  );

  /** Continue the source in a new session holding a copy of its transcript. */
  const restartAsFork = async (
    c: Context,
    run: RestartRun,
  ): Promise<Response> => {
    const { body, projectId, sessionId, projectPath, originalMetadata } = run;
    const { sourceSession, sourceProvider, successor, oldProcess } = run;
    const { sandboxLevel, sandboxNetworkFirewall } = run.request;
    const { permissionMode } = successor;
    const listedId = listedProjectId(
      deps.sessionMetadataService,
      run.worktreeOf ?? projectId,
    );
    const claimed =
      await deps.sessionMetadataService?.nextForkOrdinal(sessionId);
    const lineageRootId = claimed?.lineageRootId ?? sessionId;
    const forkTitle = deriveForkTitle({
      preferredTitle: originalMetadata?.customTitle,
      sourceSession,
      ordinal: claimed?.ordinal ?? 1,
    });
    let fork: Awaited<ReturnType<Supervisor["forkSession"]>>;
    try {
      fork = await deps.supervisor.forkSession({
        creation: creationForRequest(c, body.creationProvenance, {
          continuedFrom: sessionId,
        }),
        sessionId,
        projectPath,
        worktreeOf: run.worktreeOf,
        worktreeOwner: run.worktreeOwner,
        providerName: sourceProvider,
        upToMessageId: body.forkUpToMessageId,
        initialPrompt: body.reason?.trim() || "Continue from this fork point.",
        title: forkTitle,
        launchOverrides: {
          requestedModel: successor.requestedModel,
          thinking: body.thinking,
          permissionMode,
          serviceTier:
            body.serviceTier !== undefined
              ? (successor.serviceTier ?? null)
              : undefined,
        },
        sandboxLevel,
        sandboxNetworkFirewall,
        sandboxStateKey: originalMetadata?.sandboxStateKey,
      });
    } catch (error) {
      await releaseFailedForkNumber(
        deps.sessionMetadataService,
        claimed,
        error,
      );
      getLogger().warn(
        {
          event: "restart_fork_failed",
          sessionId,
          projectId,
          sourceProvider,
          upToMessageId: body.forkUpToMessageId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Transcript fork failed",
      );
      if (error instanceof ForkSettingsPersistenceError)
        return c.json(
          {
            error: error.message,
            sessionId: error.sessionId,
            projectId: listedId,
          },
          error.status as 409 | 500,
        );
      return c.json(
        {
          error:
            error instanceof Error ? error.message : "Transcript fork failed",
        },
        error instanceof RouterUnavailable ? 409 : 500,
      );
    }

    const forkMessage = body.reason?.trim() || "Continue from this fork point.";
    let launched: LaunchResult;
    try {
      launched = await deps.supervisor.resumeSession(
        fork.sessionId,
        projectPath,
        { text: forkMessage, mode: permissionMode },
        permissionMode,
        {
          // Fork rejects a provider change above, so these are the source
          // provider's settings.
          ...successor.settings,
          sandboxStateKey:
            fork.sandboxStateKey ?? originalMetadata?.sandboxStateKey,
        },
        copiedSessionLaunch(deps.sessionMetadataService, fork.sessionId),
      );
    } catch (error) {
      return c.json(
        {
          error:
            error instanceof Error ? error.message : "Fork continuation failed",
          sessionId: fork.sessionId,
          projectId: listedId,
        },
        lostWorktree(error) ? 409 : 500,
      );
    }

    const outcome = settleLaunch(launched, {
      whenQueued: "cancel",
      supervisor: deps.supervisor,
      notStartedError:
        "Fork could not start immediately; old process was left running",
    });
    if (outcome.kind !== "started") {
      // The fork exists either way; name it.
      return refusedLaunchResponse(c, outcome, {
        sessionId: fork.sessionId,
        projectId: listedId,
      });
    }
    const result = outcome.process;

    void deps.userUsageService?.recordSession(actingUsername(c));
    // The fork's creation recorded the source's preferences; it keeps the
    // ones its process started with: the request's, defaults included.
    await persistLaunchMetadata(deps.sessionMetadataService, result.sessionId, {
      promptSuggestionMode: result.promptSuggestionMode,
      recapAfterSeconds: result.recapAfterSeconds,
      sandbox: {
        level: sandboxLevel,
        networkFirewall: sandboxNetworkFirewall,
        stateKey:
          result.sandboxStateKey ??
          fork.sandboxStateKey ??
          originalMetadata?.sandboxStateKey,
        projectPath,
        projectId: result.launchProjectId,
      },
    });
    await recordNewSession(
      result.sessionId,
      { forkLineageRootId: lineageRootId },
      { title: forkTitle },
    );

    const oldProcessAbortDeferred = abortOldProcessAfterReplacementActivity(
      oldProcess,
      result,
    );

    return c.json({
      sessionId: result.sessionId,
      processId: result.id,
      projectId: result.projectId,
      provider: result.provider,
      model: result.resolvedModel ?? result.model,
      title: forkTitle,
      permissionMode: result.permissionMode,
      appliedPermissionMode: result.appliedPermissionMode,
      modeVersion: result.modeVersion,
      recapAfterSeconds: result.recapAfterSeconds,
      sandboxEnforcement: result.sandboxEnforcement,
      restartedFrom: sessionId,
      forkUpToMessageId: body.forkUpToMessageId,
      oldProcessId: oldProcess?.id,
      oldProcessInterrupted: run.oldProcessInterrupted,
      oldProcessAbortDeferred,
      oldProcessAborted: false,
    });
  };

  /** Continue the source in a fresh session seeded with a bounded handoff. */
  const restartAsHandoff = async (
    c: Context,
    run: RestartRun,
  ): Promise<Response> => {
    const { body, project, projectId, sessionId, projectPath } = run;
    const { sourceSession, sourceProvider, successor, oldProcess } = run;
    const { handoffText, sandboxLevel, sandboxNetworkFirewall } = run.request;
    const { permissionMode } = successor;
    const handoffTitle = deriveRestartTitle({
      preferredTitle: run.originalMetadata?.customTitle,
      sourceSession,
    });
    const handoff =
      handoffText ??
      (await buildHandoffText({
        project,
        projectId,
        sessionId,
        handoffTitle,
        sourceSession,
        sourceProvider,
        oldProcess,
        sourceUrl: body.sourceUrl,
        projectPath,
        deletedWorktreePath: run.handoffTarget?.deletedWorktreePath,
      }));

    const outcome = settleLaunch(
      await deps.supervisor.startSession(
        projectPath,
        {
          text: handoff,
          mode: permissionMode,
        },
        permissionMode,
        // The client name matches the Codex default; a restart has named
        // itself since provider client identity was added.
        { ...successor.settings, clientName: "yep-anywhere" },
        {
          ...(run.worktreeOf && {
            projectId: run.worktreeOf,
            worktreePath: projectPath,
          }),
          worktreeOwner: run.worktreeOwner,
          creation: creationForRequest(c, body.creationProvenance, {
            continuedFrom: sessionId,
          }),
        },
      ),
      {
        whenQueued: "cancel",
        supervisor: deps.supervisor,
        notStartedError:
          "Restart could not start immediately; old process was left running",
      },
    );
    if (outcome.kind !== "started") return refusedLaunchResponse(c, outcome);
    const result = outcome.process;

    void deps.userUsageService?.recordSession(actingUsername(c));
    // Creation recorded the requested preferences; the handoff keeps the
    // recap delay its process started with, a default included.
    await persistLaunchMetadata(deps.sessionMetadataService, result.sessionId, {
      recapAfterSeconds: result.recapAfterSeconds,
      sandbox: {
        level: sandboxLevel,
        networkFirewall: sandboxNetworkFirewall,
        stateKey: result.sandboxStateKey,
        projectPath: result.sandboxProjectPath ?? result.projectPath,
        projectId: result.launchProjectId,
      },
    });
    await recordNewSession(result.sessionId, { title: handoffTitle });

    const oldProcessAbortDeferred = abortOldProcessAfterReplacementActivity(
      oldProcess,
      result,
    );

    return c.json({
      sessionId: result.sessionId,
      processId: result.id,
      projectId: result.projectId,
      provider: result.provider,
      model: result.resolvedModel ?? result.model,
      title: handoffTitle,
      permissionMode: result.permissionMode,
      appliedPermissionMode: result.appliedPermissionMode,
      modeVersion: result.modeVersion,
      recapAfterSeconds: result.recapAfterSeconds,
      sandboxEnforcement: result.sandboxEnforcement,
      restartedFrom: sessionId,
      handoffTarget: run.handoffTarget,
      oldProcessId: oldProcess?.id,
      oldProcessInterrupted: run.oldProcessInterrupted,
      oldProcessAbortDeferred,
      oldProcessAborted: false,
    });
  };

  // POST /api/projects/:projectId/sessions/:sessionId/restart
  // Start a fresh session from a bounded handoff, then terminate the old YA-owned process.
  routes.post("/projects/:projectId/sessions/:sessionId/restart", async (c) => {
    const requestedProjectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");
    if (isRoutedSession(sessionId)) {
      return c.json(
        { error: routedSessionUnsupportedMessage("Restart and handoff") },
        409,
      );
    }

    if (!isUrlProjectId(requestedProjectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }

    const parsedBody = parseOptionalRestartSessionBody(await c.req.text());
    if ("error" in parsedBody) {
      return c.json({ error: parsedBody.error }, 400);
    }
    const { body } = parsedBody;

    const originalMetadata =
      deps.sessionMetadataService?.getMetadata?.(sessionId);
    const request = resolveRestartRequest(body, {
      metadata: originalMetadata,
      executor: () => deps.sessionMetadataService?.getExecutor(sessionId),
    });
    if ("error" in request) {
      return c.json({ error: request.error }, request.status);
    }
    const { restartMode, helperSettings } = request;

    const place = await (restartMode === "fork"
      ? openForkPlace
      : openHandoffPlace)(deps, sessionId, requestedProjectId);
    if ("refusal" in place) {
      return c.json(place.refusal.body, place.refusal.status);
    }
    const { projectId, project } = place;
    // Both before anything touches the source: another folder took the
    // worktree's place, or the user agreed to another folder.
    await assertWorktreeOf(place.worktreeOwner, place.folder);
    if (
      place.target &&
      request.expectedHandoffTarget &&
      !isSameHandoffTarget(place.target, request.expectedHandoffTarget)
    ) {
      return c.json(
        {
          error: `This handoff now starts in another folder than the one shown: ${place.target.path}. Nothing was started.`,
          code: HANDOFF_TARGET_CHANGED,
          handoffTarget: place.target,
        },
        409,
      );
    }

    const oldProcess = deps.supervisor.getProcessForSession(sessionId);
    const metadataProvider = deps.sessionMetadataService?.getProvider(
      sessionId,
    ) as ProviderName | undefined;
    const preferredSourceProvider =
      metadataProvider ?? oldProcess?.provider ?? project.provider;
    const loadSourceSession = () =>
      loadRestartSourceSession(
        project,
        sessionId,
        projectId,
        preferredSourceProvider,
        oldProcess,
      );
    let sourceSession: Session | null = null;

    // Fork validation must use the source transcript, but it must not disturb
    // the source process until every unsupported request has been rejected.
    if (restartMode === "fork") {
      sourceSession = await loadSourceSession();
      if (!sourceSession) {
        return c.json({ error: "Session not found" }, 404);
      }
      const forkError = forkSourceError(
        deps.supervisor,
        body.provider,
        sourceSession.provider ?? preferredSourceProvider,
      );
      if (forkError) {
        return c.json({ error: forkError }, 400);
      }
    }

    // Fork copies the transcript as-is. Handoff first asks the provider to
    // compact so the bounded transcript can include that boundary when one is
    // available. A supplied draft was already built from a compacted
    // transcript by the preview route, so compacting again would only spend
    // tokens to produce a boundary this restart will not read.
    if (restartMode !== "fork" && request.handoffText === undefined) {
      await tryRestartCompact(oldProcess);
    }
    const oldProcessInterrupted =
      await interruptOldProcessForHandoff(oldProcess);
    if (restartMode !== "fork") {
      sourceSession = await loadSourceSession();
    }
    if (!sourceSession) {
      return c.json({ error: "Session not found" }, 404);
    }

    const sourceProvider = sourceSession.provider ?? preferredSourceProvider;
    const run: RestartRun = {
      body,
      request,
      project,
      projectId,
      sessionId,
      projectPath: place.folder,
      worktreeOf: place.worktreeOf,
      worktreeOwner: place.worktreeOwner,
      handoffTarget: place.target,
      originalMetadata,
      sourceSession,
      sourceProvider,
      successor: buildSuccessorLaunch({
        sessionId,
        sourceMetadata: originalMetadata,
        sourceProvider,
        providerName: body.provider ?? sourceProvider,
        sandboxLevel: request.sandboxLevel,
        sandboxNetworkFirewall: request.sandboxNetworkFirewall,
        request: {
          model: body.model,
          thinking: body.thinking,
          serviceTier:
            body.serviceTier !== undefined
              ? (normalizeOptionalServiceTier(body.serviceTier) ?? null)
              : undefined,
          permissionMode: body.mode,
          permissions: body.permissions,
          recapMode: helperSettings.recapMode,
          recapAfterSeconds: helperSettings.recapAfterSeconds,
          promptSuggestionMode: helperSettings.promptSuggestionMode,
          helperSideModel: helperSettings.helperSideModel,
        },
      }),
      oldProcess,
      oldProcessInterrupted,
    };
    return restartMode === "fork"
      ? restartAsFork(c, run)
      : restartAsHandoff(c, run);
  });

  // POST /api/projects/:projectId/sessions/:sessionId/stale-handoff
  // A turn refused because its session went cold under the limited-user
  // freshness cutoff, delivered instead as the first turn of a new session
  // seeded with a bounded handoff of the old one
  // (topics/limited-users.md § Freshness). Unlike restart, the source is
  // neither compacted nor interrupted: either would spend the cold context
  // this exists to avoid, and the old session is left exactly as it was.
  routes.post(
    "/projects/:projectId/sessions/:sessionId/stale-handoff",
    async (c) => {
      const requestedProjectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      if (isRoutedSession(sessionId)) {
        return c.json(
          { error: routedSessionUnsupportedMessage("Handoff") },
          409,
        );
      }
      if (!isUrlProjectId(requestedProjectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }
      const target = await successorTarget(c, requestedProjectId, sessionId);
      if (target.refusal) return target.refusal;
      const work = await openSessionWorkProject(
        deps,
        sessionId,
        requestedProjectId,
      );
      if ("refusal" in work) {
        return c.json(work.refusal.body, work.refusal.status);
      }
      const { projectId, project } = work;

      let body: StartSessionBody;
      try {
        body = await c.req.json<StartSessionBody>();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const modeError = permissionModeError(body.mode);
      if (modeError) {
        return c.json({ error: modeError }, 400);
      }
      if (!hasSessionMessageContent(body)) {
        return c.json({ error: "Message is required" }, 400);
      }

      const originalMetadata =
        deps.sessionMetadataService?.getMetadata?.(sessionId);
      const oldProcess = deps.supervisor.getProcessForSession(sessionId);
      const metadataProvider = deps.sessionMetadataService?.getProvider(
        sessionId,
      ) as ProviderName | undefined;
      const preferredSourceProvider =
        metadataProvider ?? oldProcess?.provider ?? project.provider;
      const sourceSession = await loadRestartSourceSession(
        project,
        sessionId,
        projectId,
        preferredSourceProvider,
        oldProcess,
      );
      if (!sourceSession) {
        return c.json({ error: "Session not found" }, 404);
      }
      const sourceProvider = sourceSession.provider ?? preferredSourceProvider;

      // The request names no launch settings: the lock supplies what it
      // fixes, the source session the rest, so nothing here can conflict
      // with the lock.
      const launchBody: LimitedLaunchBody = {};
      const limitedLaunch = applyLimitedLaunchPolicy(c, launchBody);
      if (limitedLaunch.kind === "error") {
        return c.json({ error: limitedLaunch.error }, 403);
      }
      const limited = limitedLaunch.kind === "applied";
      const sandbox: { level: SessionSandboxLevel; networkFirewall: boolean } =
        limited
          ? { level: "project-write", networkFirewall: true }
          : {
              level: originalMetadata?.sandboxLevel ?? "none",
              networkFirewall:
                persistedSandboxNetworkFirewall(originalMetadata),
            };
      const executorError = limited
        ? undefined
        : retiredExecutorError(
            deps.sessionMetadataService?.getExecutor(sessionId),
          );
      if (executorError) {
        return c.json({ error: executorError }, 400);
      }
      const { permissionMode, settings } = buildSuccessorLaunch({
        sessionId,
        sourceMetadata: originalMetadata,
        sourceProvider,
        providerName:
          (launchBody.provider as ProviderName | undefined) ?? sourceProvider,
        sandboxLevel: sandbox.level,
        sandboxNetworkFirewall: sandbox.networkFirewall,
        instructionUsername: actingUsername(c),
        request: {
          model: launchBody.model,
          thinking: launchBody.thinking as ThinkingOption | undefined,
          permissionMode: body.mode,
        },
      });
      const projectPath = sandboxWorkingProjectPath(
        originalMetadata,
        project.path,
      );
      const worktreeOf = successorWorktreeOwner(
        originalMetadata,
        projectId,
        projectPath,
      );

      const handoffTitle = deriveRestartTitle({
        preferredTitle: originalMetadata?.customTitle,
        sourceSession,
      });
      const handoff = await buildHandoffText({
        project,
        projectId,
        sessionId,
        handoffTitle,
        sourceSession,
        sourceProvider,
        oldProcess,
        projectPath,
        purpose: "cold-session",
      });
      const serverTimestamp = Date.now();
      const userMessage: UserMessage = {
        text: `${handoff}\n\n## New Message\n\n${body.message}`,
        images: body.images,
        documents: body.documents,
        attachments: body.attachments,
        mode: body.mode,
        tempId: body.tempId,
        metadata: buildUserMessageMetadata(
          body,
          serverTimestamp,
          "direct",
          actingUsername(c),
        ),
      };

      const outcome = settleLaunch(
        await deps.supervisor.startSession(
          projectPath,
          userMessage,
          permissionMode,
          settings,
          {
            projectId: target.launchProjectId ?? worktreeOf ?? project.id,
            // A limited user's launch is admitted under the project they were
            // granted, and the link files it.
            ...(worktreeOf && !target.launchProjectId
              ? { worktreePath: projectPath }
              : {}),
            worktreeOwner: work.worktreeOwner,
            creation: creationForRequest(c, body.creationProvenance, {
              continuedFrom: sessionId,
            }),
          },
        ),
        { whenQueued: "wait" },
      );
      if (outcome.kind === "refused") return refusedLaunchResponse(c, outcome);
      void deps.userUsageService?.recordSession(actingUsername(c));
      void deps.userUsageService?.recordTurn(actingUsername(c), body.message);
      if (outcome.kind === "queued") {
        return c.json({ ...outcome.queued, serverTimestamp }, 202);
      }
      const result = outcome.process;

      await recordNewSession(result.sessionId, { title: handoffTitle });
      return c.json({
        sessionId: result.sessionId,
        processId: result.id,
        projectId: result.projectId,
        provider: result.provider,
        model: result.resolvedModel ?? result.model,
        title: handoffTitle,
        permissionMode: result.permissionMode,
        appliedPermissionMode: result.appliedPermissionMode,
        modeVersion: result.modeVersion,
        recapAfterSeconds: result.recapAfterSeconds,
        sandboxEnforcement: result.sandboxEnforcement,
        serverTimestamp,
        staleHandoffFrom: sessionId,
      });
    },
  );
}
