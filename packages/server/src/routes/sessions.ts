import type { NestedHarnessRelationshipService } from "../sessions/NestedHarnessRelationshipService.js";
import type { ProviderChildRelationshipService } from "../sessions/ProviderChildRelationshipService.js";
import { sessionCreationReceipt } from "../sessions/session-creation-acceptance.js";
import {
  type ProviderName,
  type UrlProjectId,
  isUrlProjectId,
  isYaSessionId,
  readQueuedYaCommand,
  type UpdateClearloopRequest,
} from "@yep-anywhere/shared";
import {
  ClearloopConflictError,
  type ClearloopService,
} from "../services/ClearloopService.js";
import { Hono } from "hono";
import type { ISessionIndexService } from "../indexes/types.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectMetadataService } from "../metadata/index.js";
import type { NotificationService } from "../notifications/index.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { createSessionProjectRouting } from "./session-project-routing.js";
import { createSessionCreationRequests } from "./session-creation-requests.js";
import { registerSessionCreationRoutes } from "./session-creation-routes.js";
import { registerSessionResumeRoutes } from "./session-resume-routes.js";
import { registerNativeSessionRoutes } from "./native-session-routes.js";
import { settleLaunch } from "../sessions/session-launch-outcome.js";
import { createNewSessionRecorder } from "../sessions/session-launch-metadata.js";
import { createSessionLaunchSettings } from "../sessions/session-launch-settings.js";
import type { UserMessage } from "../sdk/types.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import type { ProjectQueueScheduler } from "../services/ProjectQueueScheduler.js";
import { describeQueuedYaCommandProblem } from "../services/project-queue-message.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import type { CodexSessionReader } from "../sessions/codex-reader.js";
import type { GrokSessionReader } from "../sessions/grok-reader.js";
import type { PiSessionReader } from "../sessions/pi-reader.js";
import { extractLastAgentExcerpt } from "../sessions/agent-excerpt.js";
import { applyRecapOverlayToSummary } from "../sessions/recap-overlays.js";
import {
  boundSessionSource,
  resolveLegacySessionSource,
  findSessionSummaryAcrossProviders,
} from "../sessions/provider-resolution.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Message, Project } from "../supervisor/types.js";
import { buildUserMessageMetadata } from "./session-request-helpers.js";
import { providerResolutionDeps } from "./session-provider-resolution.js";
import {
  createSessionRewindCommands,
  type RewindCut,
} from "./session-rewind-command.js";
import { registerSessionDetailRoute } from "./session-detail-routes.js";
import {
  createSuccessorProjectGuard,
  registerSessionMutationGuards,
} from "./session-mutation-guards.js";
import { registerSessionDetailSubresourceRoutes } from "./session-detail-subresource-routes.js";
import { registerSessionMetadataRoutes } from "./session-metadata-routes.js";
import { createRestartSourceSessionLoader } from "./session-restart-source.js";
import { registerSessionRecapRoute } from "./session-recap-routes.js";
import { registerSessionRestartRoutes } from "./session-restart-routes.js";
import { registerSessionForkRoute } from "./session-fork-routes.js";
import { registerSessionRetitleRoute } from "./session-retitle-routes.js";
import { registerSessionForkSummaryRoutes } from "./session-fork-summary-routes.js";
import { registerSessionCloneRoute } from "./session-clone-routes.js";
import { registerSessionMessageRoute } from "./session-message-routes.js";
import { createTaskRewind } from "./task-rewind.js";
import { registerSessionQueueRoutes } from "./session-queue-routes.js";
import { registerSessionInputRoutes } from "./session-input-routes.js";
import { principalFor } from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import type { EventBus } from "../watcher/index.js";
import { resolveExistingSessionIdentity } from "./session-existing-identity.js";
import type { SessionReaderFactory } from "../sessions/types.js";
import { findSessionWorkProjectId } from "./session-folder-lookup.js";
import {
  filedProjectId,
  listedProjectId,
} from "../metadata/session-working-project.js";

export interface SessionsDeps {
  providerChildRelationships?: ProviderChildRelationshipService;
  harnessRelationships?: Pick<
    NestedHarnessRelationshipService,
    "observeTranscript"
  >;
  getLimitedUserGrants?: (
    username: string,
  ) => import("@yep-anywhere/shared").LimitedUserGrants | null;
  signal?: AbortSignal;
  onIssueWindow?: (
    source: { sessionId: string; projectId: string },
    messages: readonly Message[],
  ) => void;
  supervisor: Supervisor;
  scanner: ProjectScanner;
  readerFactory: SessionReaderFactory;
  externalTracker?: ExternalSessionTracker;
  notificationService?: NotificationService;
  sessionIndexService?: ISessionIndexService;
  sessionMetadataService?: SessionMetadataService;
  /** Records who started each session and who sent each turn. */
  userUsageService?: UserUsageService;
  projectMetadataService?: ProjectMetadataService;
  projectQueueScheduler?: Pick<
    ProjectQueueScheduler,
    "reserveUserSessionStart" | "sessionProjectChanged" | "setYaCommandRunner"
  >;
  eventBus?: EventBus;
  codexScanner?: CodexSessionScanner;
  codexSessionsDir?: string;
  /** Optional shared Codex reader factory for cross-provider session lookups */
  codexReaderFactory?: (projectPath: string) => CodexSessionReader;
  /** Grok sessions directory (defaults to ~/.grok/sessions) */
  grokSessionsDir?: string;
  /** Optional shared Grok reader factory for cross-provider session lookups */
  grokReaderFactory?: (projectPath: string) => GrokSessionReader;
  /** pi sessions directory (defaults to ~/.pi/agent/sessions) */
  piSessionsDir?: string;
  /** Optional shared pi reader factory for cross-provider session lookups */
  piReaderFactory?: (projectPath: string) => PiSessionReader;
  /** ServerSettingsService for reading global instructions */
  serverSettingsService?: ServerSettingsService;
  /** ModelInfoService for context window lookups */
  modelInfoService?: ModelInfoService;
  /** Durable store for recovered patient queued messages */
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  /** Same-session `/clearloop` jobs; this module supplies its runner. */
  clearloopService?: ClearloopService;
  /** Materializes image-bearing tool results for authenticated session reads. */
  toolResultMediaStore?: ToolResultMediaStore;
  /** Data directory for local security/audit logs */
  dataDir?: string;
  /** Test-only session-detail augmentation delay for performance clock probes. */
  persistedAugmentDelayMs?: number;
  /** Authenticated exact probes for bare absolute-path viewer links. */
  resolveAbsoluteFilePaths?: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
}

export function createSessionsRoutes(deps: SessionsDeps): Hono {
  const routes = new Hono();
  const { creationForRequest, creationAcceptance } =
    createSessionCreationRequests(deps);
  routes.get("/session-creations/:requestId", (c) => {
    const principal = principalFor(c);
    const owner =
      principal.kind === "limited"
        ? { kind: "limited" as const, username: principal.username }
        : { kind: "superuser" as const };
    const requestId = c.req.param("requestId");
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(requestId))
      return c.json({ error: "Invalid creation request id" }, 400);
    const saved = deps.sessionMetadataService?.creations.get(owner, requestId);
    if (!saved) return c.json({ error: "Creation request not found" }, 404);
    if (saved.deleted)
      return c.json({ error: "Session creation was deleted" }, 410);
    return c.json(sessionCreationReceipt(saved));
  });
  const storedIdentityFor = (sessionId: string) =>
    isYaSessionId(sessionId)
      ? deps.sessionMetadataService?.identities?.resolveYa(sessionId)
      : undefined;
  registerSessionMutationGuards(routes, deps);
  const successorTarget = createSuccessorProjectGuard(deps, storedIdentityFor);
  // Successors of a router-pinned session would launch without its pin and
  // run on the owner's direct provider login; refuse them up front.
  const isRoutedSession = (sessionId: string): boolean =>
    Boolean(
      deps.sessionMetadataService?.getMetadata?.(sessionId)?.routerBinding,
    );
  const recordNewSession = createNewSessionRecorder(deps);

  const {
    getGrokNativeProjectId,
    buildGrokNativeRedirectPath,
    buildSessionProjectRedirectPath,
    resolveSessionProjectRouting,
  } = createSessionProjectRouting(deps, storedIdentityFor);

  const { getGlobalInstructions, buildResumeLaunch, buildSuccessorLaunch } =
    createSessionLaunchSettings(deps);

  /**
   * Ids of the rewinds a detail response's projection applied, so a client
   * holding a cached transcript can tell whether it predates a rewind
   * (topics/session-rewind.md). Absent when the session has none.
   */
  const rewindRecordIdsFor = (sessionId: string): string[] | undefined => {
    const records = deps.sessionMetadataService?.getRewindRecords?.(sessionId);
    return records?.length ? records.map((record) => record.id) : undefined;
  };

  const loadRestartSourceSession = createRestartSourceSessionLoader(deps);

  registerNativeSessionRoutes(routes, deps);
  const sessionDetailRouting = {
    resolveSessionProjectRouting,
    buildSessionProjectRedirectPath,
    getGrokNativeProjectId,
    buildGrokNativeRedirectPath,
    rewindRecordIdsFor,
    storedIdentityFor,
  };
  registerSessionDetailSubresourceRoutes(routes, deps, sessionDetailRouting);

  // PUT /api/projects/:projectId/sessions/:sessionId/project
  // Reclassify a session under a different YA project without sending any
  // provider-visible turn. The provider transcript remains under
  // transcriptProjectId; relative file links and UI routing use projectId.
  routes.put("/projects/:projectId/sessions/:sessionId/project", async (c) => {
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");

    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    if (!deps.sessionMetadataService) {
      return c.json({ error: "Session metadata service unavailable" }, 503);
    }

    let body: { projectId?: unknown };
    try {
      body = await c.req.json<{ projectId?: unknown }>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    const targetProjectId = body.projectId;
    if (
      typeof targetProjectId !== "string" ||
      !isUrlProjectId(targetProjectId)
    ) {
      return c.json({ error: "Invalid target project ID format" }, 400);
    }

    const targetProject =
      await deps.scanner.getOrCreateProject(targetProjectId);
    if (!targetProject) {
      return c.json({ error: "Target project not found" }, 404);
    }

    const metadata = deps.sessionMetadataService.getMetadata(sessionId);
    const identity = await resolveExistingSessionIdentity({
      sessionId,
      requestProjectId: projectId,
      metadata: metadata
        ? { ...metadata, workingProjectId: undefined }
        : undefined,
      folderOptional: true,
      scanner: deps.scanner,
      providerDeps: providerResolutionDeps(deps),
    });
    if (!identity) {
      return c.json({ error: "Session not found" }, 404);
    }
    const listedTargetId = listedProjectId(
      deps.sessionMetadataService,
      targetProjectId,
    );
    const previousWorkingProjectId = filedProjectId(
      deps.sessionMetadataService,
      metadata,
      identity.workingProjectId,
    );
    const transcriptProjectId = identity.transcriptProjectId;

    // A worktree's session already belongs to the owning project. Saving that
    // project as a move would run its next turn in the main checkout.
    const returnsHome =
      targetProjectId === transcriptProjectId ||
      targetProjectId ===
        listedProjectId(deps.sessionMetadataService, transcriptProjectId);
    const storedWorkingProjectId = returnsHome ? undefined : targetProjectId;
    const storedTranscriptProjectId = returnsHome
      ? undefined
      : transcriptProjectId;

    await deps.sessionMetadataService.setWorkingProject(
      sessionId,
      storedWorkingProjectId,
      storedTranscriptProjectId,
    );
    deps.projectQueueScheduler?.sessionProjectChanged(
      previousWorkingProjectId,
      listedTargetId,
    );

    deps.eventBus?.emit({
      type: "session-metadata-changed",
      sessionId,
      projectId: listedTargetId,
      transcriptProjectId: storedTranscriptProjectId ?? null,
      timestamp: new Date().toISOString(),
    });

    return c.json({
      updated: true,
      projectId: listedTargetId,
      transcriptProjectId: storedTranscriptProjectId ?? null,
    });
  });

  // POST /api/projects/:projectId/sessions/:sessionId/refresh-preview
  // On-demand recompute of the hover-card recent-activity excerpt for a
  // non-running session (its live state is otherwise only refreshed when the
  // session is resumed). Fast reverse-scan of the JSONL, then push the result
  // to lists/hovers via a session-updated event so the preview updates in
  // place without flicker. See topics/session-hovercard-recent-activity.md.
  routes.post(
    "/projects/:projectId/sessions/:sessionId/refresh-preview",
    async (c) => {
      const projectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }
      const routing = await resolveSessionProjectRouting(
        projectId as UrlProjectId,
        sessionId,
      );
      if ("redirectProjectId" in routing) {
        return c.redirect(
          buildSessionProjectRedirectPath(
            routing.redirectProjectId,
            sessionId,
            "/refresh-preview",
            c.req.url,
          ),
          307,
        );
      }
      if ("error" in routing) {
        return c.json({ error: routing.error }, routing.status);
      }
      const transcriptProject = routing.transcriptProject;
      const transcriptProjectId = routing.transcriptProjectId;
      const metadataProvider = deps.sessionMetadataService?.getProvider(
        sessionId,
      ) as ProviderName | undefined;
      const recapMessages =
        deps.sessionMetadataService?.getRecapMessages?.(sessionId) ?? [];
      let lastAgentText: string | undefined;
      if (recapMessages.length > 0) {
        const summaryResult = await findSessionSummaryAcrossProviders(
          transcriptProject,
          sessionId,
          transcriptProjectId,
          providerResolutionDeps(deps),
          metadataProvider,
        );
        if (summaryResult?.summary) {
          lastAgentText = applyRecapOverlayToSummary(
            summaryResult.summary,
            recapMessages,
          ).lastAgentText;
        }
      }

      // A bounded reader's undefined is unknown, never a cue for a complete
      // read; only readers with no bounded excerpt yet take that one.
      const sourceDeps = providerResolutionDeps(deps);
      const bound = boundSessionSource(
        transcriptProject,
        sessionId,
        sourceDeps,
      );
      const legacy =
        bound === undefined
          ? await resolveLegacySessionSource(
              {
                provider: transcriptProject.provider,
                reader: deps.readerFactory(transcriptProject),
                sessionDir: transcriptProject.sessionDir,
                kind: "primary",
              },
              sessionId,
              { ...transcriptProject, id: transcriptProjectId },
              sourceDeps,
            )
          : undefined;
      const readable = bound ?? legacy;
      const reader = readable?.source.reader;
      if (lastAgentText === undefined && reader?.getLastAgentExcerpt) {
        lastAgentText = await reader.getLastAgentExcerpt(
          readable!.nativeSessionId,
        );
      } else if (lastAgentText === undefined) {
        const normalized = await loadRestartSourceSession(
          transcriptProject,
          sessionId,
          transcriptProjectId,
          metadataProvider,
        );
        if (normalized) {
          lastAgentText = extractLastAgentExcerpt(normalized.messages);
        }
      }
      if (lastAgentText !== undefined) {
        deps.eventBus?.emit({
          type: "session-updated",
          sessionId,
          projectId: routing.workingProjectId,
          lastAgentText,
          timestamp: new Date().toISOString(),
        });
      }
      return c.json({ lastAgentText: lastAgentText ?? null });
    },
  );

  registerSessionDetailRoute(routes, deps, sessionDetailRouting);

  registerSessionCreationRoutes(routes, deps, {
    creationAcceptance,
    getGlobalInstructions,
  });

  const rewindCommands = createSessionRewindCommands(
    deps,
    loadRestartSourceSession,
  );
  const taskRewind = createTaskRewind(deps, rewindCommands);
  registerSessionResumeRoutes(routes, deps, {
    taskRewind,
    buildResumeLaunch,
    getGlobalInstructions,
  });

  registerSessionRecapRoute(routes, deps, { getGlobalInstructions });

  registerSessionRestartRoutes(routes, deps, {
    buildSuccessorLaunch,
    creationForRequest,
    isRoutedSession,
    loadRestartSourceSession,
    recordNewSession,
    successorTarget,
  });

  // ---------------------------------------------------------------------
  // Same-session rewind, /clear N, and /clearloop (topics/session-rewind.md)
  // ---------------------------------------------------------------------

  const { resolveRewindProvider, rewindSessionToCut, runRewindCommand } =
    rewindCommands;

  const parseRewindCut = (body: unknown): RewindCut | { error: string } => {
    if (!body || typeof body !== "object") return { error: "Invalid body" };
    const cut = (body as { cut?: unknown }).cut;
    if (!cut || typeof cut !== "object") return { error: "cut is required" };
    const kind = (cut as { kind?: unknown }).kind;
    const sourceMessageId = (cut as { sourceMessageId?: unknown })
      .sourceMessageId;
    if (kind !== "after-user-turn" && kind !== "before-user-turn") {
      return { error: "cut.kind must be after-user-turn or before-user-turn" };
    }
    if (typeof sourceMessageId !== "string" || !sourceMessageId.trim()) {
      return { error: "cut.sourceMessageId is required" };
    }
    return { kind, sourceMessageId: sourceMessageId.trim() };
  };

  /** Resume the session with one direct prompt using its saved launch settings. */
  const sendClearloopPrompt = async (input: {
    project: Project;
    projectId: UrlProjectId;
    sessionId: string;
    prompt: string;
  }): Promise<void> => {
    const { project, projectId, sessionId } = input;
    const { providerName } = await resolveRewindProvider(
      project,
      projectId,
      sessionId,
    );
    // No client asks for this turn, so the settings the session last applied
    // stand in for the choices a resume request would carry.
    const saved =
      deps.sessionMetadataService?.getEffectiveLaunchSettings?.(sessionId);
    const launch = buildResumeLaunch({
      sessionId,
      providerName,
      workingProjectPath: project.path,
      request: {
        serviceTier: saved?.serviceTier ?? undefined,
        thinking: saved?.thinking ?? undefined,
        effort: saved?.effort ?? undefined,
        // The iteration's rewind is armed as the session's pending rewind;
        // the supervisor applies it when this resume launches the process.
        resumeMode: "full",
      },
    });
    if ("error" in launch) throw new Error(launch.error);
    const userMessage: UserMessage = {
      text: input.prompt,
      // YA-injected, not a principal's turn: no sender and no usage record.
      metadata: buildUserMessageMetadata({}, Date.now(), "direct"),
    };
    // A queued send runs when a worker frees up.
    const outcome = settleLaunch(
      await deps.supervisor.resumeSession(
        sessionId,
        launch.projectPath,
        userMessage,
        saved?.permissionMode,
        launch.settings,
        { requireProviderSessionId: true },
      ),
      { whenQueued: "wait" },
    );
    if (outcome.kind === "refused") throw new Error(outcome.error);
  };

  deps.clearloopService?.setRunner({
    rewind: async ({ sessionId, projectId, job, iteration }) => {
      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) throw new Error("Project not found");
      const result = await rewindSessionToCut({
        project,
        projectId,
        sessionId,
        cutMessageId: job.cutMessageId,
        cutTurnIndex: job.cutTurnIndex,
        reason: "clearloop",
        clearloopId: job.id,
        clearloopIteration: iteration,
        clearloopTotal: job.total,
        clearloopPrompt: job.prompt,
      });
      if (!result.ok) throw new Error(result.error);
      return result.record ? "rewound" : "noop";
    },
    send: async ({ sessionId, projectId, job }) => {
      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) throw new Error("Project not found");
      await sendClearloopPrompt({
        project,
        projectId,
        sessionId,
        prompt: job.prompt,
      });
    },
  });

  // Route tests supply a partial scheduler; the runner is optional like the
  // other scheduler hooks this module calls.
  deps.projectQueueScheduler?.setYaCommandRunner?.({
    run: async ({ sessionId, command, commandText, ...item }) => {
      const projectId = await findSessionWorkProjectId(
        deps,
        sessionId,
        item.projectId,
      );
      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) throw new Error("Project not found");
      // The queue refused an unreadable argument when the item was queued,
      // edited, or loaded; the scheduler hands over only commands that read.
      const reading = readQueuedYaCommand(command);
      if (!reading.ok) {
        throw new Error(
          describeQueuedYaCommandProblem(command, reading.problem),
        );
      }
      const { action } = reading;
      const turnArgument =
        action.name === "clear" ? action.turnIndex : action.arguments.turnIndex;
      // A refusal fails the queued item, which keeps its text for Retry.
      const result = await runRewindCommand({
        project,
        projectId,
        sessionId,
        target: turnArgument === undefined ? {} : { turnIndex: turnArgument },
        action:
          action.name === "clearloop"
            ? {
                name: "clearloop",
                prompt: action.arguments.prompt,
                total: action.arguments.total,
                commandText,
                // The user chose a lane that waits for the project; the loop it
                // starts keeps waiting (topics/project-queue.md § Queued YA
                // commands).
                patient: true,
              }
            : { name: "clear" },
      });
      if (!result.ok) throw new Error(result.error);
    },
  });

  // POST /api/projects/:projectId/sessions/:sessionId/rewind
  routes.post("/projects/:projectId/sessions/:sessionId/rewind", async (c) => {
    const requestedProjectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");
    if (!isUrlProjectId(requestedProjectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    const projectId = await findSessionWorkProjectId(
      deps,
      sessionId,
      requestedProjectId,
    );
    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found or path does not exist" }, 404);
    }
    let body: unknown;
    try {
      body = await c.req.json<unknown>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const cut = parseRewindCut(body);
    if ("error" in cut) return c.json({ error: cut.error }, 400);
    const result = await runRewindCommand({
      project,
      projectId,
      sessionId,
      target: { cut },
      action: { name: "clear" },
    });
    if (!result.ok) {
      return c.json({ error: result.error }, result.status);
    }
    if (!("rewind" in result)) {
      throw new Error("A clear command returned no rewind result");
    }
    const { rewind } = result;
    return c.json({
      record: rewind.record,
      cutMessageId: rewind.cutMessageId,
      noop: rewind.record === null,
      processAborted: rewind.processAborted,
    });
  });

  // POST /api/projects/:projectId/sessions/:sessionId/clearloop
  routes.post(
    "/projects/:projectId/sessions/:sessionId/clearloop",
    async (c) => {
      const requestedProjectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      if (!isUrlProjectId(requestedProjectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }
      if (!deps.clearloopService) {
        return c.json({ error: "clearloop is not available" }, 404);
      }
      const projectId = await findSessionWorkProjectId(
        deps,
        sessionId,
        requestedProjectId,
      );
      const project = await deps.scanner.getOrCreateProject(projectId);
      if (!project) {
        return c.json(
          { error: "Project not found or path does not exist" },
          404,
        );
      }
      let body: unknown;
      try {
        body = await c.req.json<unknown>();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const cut = parseRewindCut(body);
      if ("error" in cut) return c.json({ error: cut.error }, 400);
      const record = body as {
        prompt?: unknown;
        total?: unknown;
        commandText?: unknown;
        patient?: unknown;
      };
      const prompt =
        typeof record.prompt === "string" ? record.prompt.trim() : "";
      const total = record.total;
      if (!prompt) return c.json({ error: "prompt is required" }, 400);
      if (
        typeof total !== "number" ||
        !Number.isInteger(total) ||
        total < 1 ||
        total > 10_000
      ) {
        return c.json({ error: "total must be an integer from 1" }, 400);
      }
      const commandText =
        typeof record.commandText === "string" && record.commandText.trim()
          ? record.commandText.trim()
          : `/clearloop ${total}: ${prompt}`;
      const result = await runRewindCommand({
        project,
        projectId,
        sessionId,
        target: { cut },
        action: {
          name: "clearloop",
          prompt,
          total,
          commandText,
          patient: record.patient === true,
        },
      });
      if (!result.ok) {
        return c.json({ error: result.error }, result.status);
      }
      if (!("job" in result)) {
        throw new Error("A clearloop command returned no job");
      }
      return c.json({ job: result.job }, 202);
    },
  );

  // PATCH /api/projects/:projectId/sessions/:sessionId/clearloop
  // Runtime controls on a running loop: the project-idle wait, and Start now.
  routes.patch(
    "/projects/:projectId/sessions/:sessionId/clearloop",
    async (c) => {
      const sessionId = c.req.param("sessionId");
      if (!deps.clearloopService) {
        return c.json({ error: "clearloop is not available" }, 404);
      }
      let body: unknown;
      try {
        body = await c.req.json<unknown>();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const request = (body ?? {}) as UpdateClearloopRequest;
      if (
        request.patient !== undefined &&
        typeof request.patient !== "boolean"
      ) {
        return c.json({ error: "patient must be a boolean" }, 400);
      }
      if (request.patient === undefined && request.startNow !== true) {
        return c.json({ error: "patient or startNow is required" }, 400);
      }
      try {
        let job =
          request.patient === undefined
            ? deps.clearloopService.getRunningJob(sessionId)
            : await deps.clearloopService.setPatience(
                sessionId,
                request.patient,
              );
        if (job && request.startNow === true) {
          job = await deps.clearloopService.startNow(sessionId);
        }
        if (!job) return c.json({ error: "No running /clearloop" }, 404);
        return c.json({ job });
      } catch (error) {
        if (error instanceof ClearloopConflictError) {
          return c.json({ error: error.message }, 409);
        }
        throw error;
      }
    },
  );

  // DELETE /api/projects/:projectId/sessions/:sessionId/clearloop
  // Cancels without stopping in-flight work or starting a turn.
  routes.delete(
    "/projects/:projectId/sessions/:sessionId/clearloop",
    async (c) => {
      const sessionId = c.req.param("sessionId");
      const job = await deps.clearloopService?.cancel(sessionId);
      if (!job) {
        return c.json({ error: "No running /clearloop" }, 404);
      }
      return c.json({ job });
    },
  );

  registerSessionForkRoute(routes, deps, {
    creationForRequest,
    loadRestartSourceSession,
    recordNewSession,
    successorTarget,
  });

  registerSessionRetitleRoute(routes, deps, {
    getGlobalInstructions,
    isRoutedSession,
    recordNewSession,
  });

  registerSessionForkSummaryRoutes(routes, deps, {
    creationForRequest,
    getGlobalInstructions,
    isRoutedSession,
    loadRestartSourceSession,
    recordNewSession,
  });

  registerSessionMessageRoute(routes, deps, {
    getGlobalInstructions,
    taskRewind,
  });

  registerSessionQueueRoutes(routes, deps, { getGlobalInstructions });

  registerSessionInputRoutes(routes, deps);

  registerSessionMetadataRoutes(routes, deps);

  registerSessionCloneRoute(routes, deps, {
    creationForRequest,
    storedIdentityFor,
    successorTarget,
  });

  return routes;
}
