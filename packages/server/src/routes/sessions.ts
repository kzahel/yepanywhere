import type { NestedHarnessRelationshipService } from "../sessions/NestedHarnessRelationshipService.js";
import type { ProviderChildRelationshipService } from "../sessions/ProviderChildRelationshipService.js";
import { sessionCreationReceipt } from "../sessions/session-creation-acceptance.js";
import {
  type ProviderName,
  type UserQuestionAnswers,
  type UrlProjectId,
  isUrlProjectId,
  isYaSessionId,
  readQueuedYaCommand,
  type SessionRewindReason,
  type SessionRewindRecord,
  type UpdateClearloopRequest,
} from "@yep-anywhere/shared";
import { isRealUserTurn } from "@yep-anywhere/shared/transcript/messageProjection";
import { randomUUID } from "node:crypto";
import {
  ClearloopConflictError,
  type ClearloopService,
} from "../services/ClearloopService.js";
import { turnIndexOf } from "../sessions/turn-index.js";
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
import {
  type StartSessionBody,
  hasSessionMessageContent,
  permissionModeError,
  namesRouterSelection,
} from "./session-launch-request.js";
import { settleLaunch } from "../sessions/session-launch-outcome.js";
import { createNewSessionRecorder } from "../sessions/session-launch-metadata.js";
import {
  createSessionLaunchSettings,
  retiredExecutorError,
} from "../sessions/session-launch-settings.js";
import { parseSlashCommandSubmission } from "../sdk/slashCommandEmulation.js";
import {
  deferSessionInput,
  prepareQueuedCompaction,
} from "./session-input-admission.js";
import { dispatchProviderCommand } from "../supervisor/provider-command.js";
import type { PermissionMode, UserMessage } from "../sdk/types.js";
import { appendApprovalAuditLog } from "../security/approvalAuditLog.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import type { ProjectQueueScheduler } from "../services/ProjectQueueScheduler.js";
import { describeQueuedYaCommandProblem } from "../services/project-queue-message.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import type { CodexSessionReader } from "../sessions/codex-reader.js";
import type { GrokSessionReader } from "../sessions/grok-reader.js";
import type { PiSessionReader } from "../sessions/pi-reader.js";
import { extractLastAgentExcerpt } from "../sessions/agent-excerpt.js";
import { readSessionRewindBoundRowId } from "../sessions/claude-rewind-bound.js";
import { applyRecapOverlayToSummary } from "../sessions/recap-overlays.js";
import {
  boundSessionSource,
  resolveLegacySessionSource,
  findSessionListSummaryAcrossProviders,
  findSessionSummaryAcrossProviders,
} from "../sessions/provider-resolution.js";
import { getProvider } from "../sdk/providers/index.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Process } from "../supervisor/Process.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Message, Project, Session } from "../supervisor/types.js";
import {
  buildUserMessageMetadata,
  normalizeOptionalServiceTier,
} from "./session-request-helpers.js";
import { resolveCompactModelSettings } from "../sessions/session-compact-thresholds.js";
import {
  isClaudeSdkProviderName,
  providerResolutionDeps,
} from "./session-provider-resolution.js";
import { messageId } from "./session-message-id.js";
import { registerSessionDetailRoute } from "./session-detail-routes.js";
import {
  createSuccessorProjectGuard,
  registerSessionMutationGuards,
} from "./session-mutation-guards.js";
import { registerSessionDetailSubresourceRoutes } from "./session-detail-subresource-routes.js";
import { registerSessionMetadataRoutes } from "./session-metadata-routes.js";
import {
  precedingChainTurn,
  resolveForkAfterBoundary,
  resolveForkBeforeBoundary,
} from "./session-fork-boundary.js";
import { createRestartSourceSessionLoader } from "./session-restart-source.js";
import { registerSessionRecapRoute } from "./session-recap-routes.js";
import { registerSessionRestartRoutes } from "./session-restart-routes.js";
import { registerSessionForkRoute } from "./session-fork-routes.js";
import { registerSessionRetitleRoute } from "./session-retitle-routes.js";
import { registerSessionForkSummaryRoutes } from "./session-fork-summary-routes.js";
import { registerSessionCloneRoute } from "./session-clone-routes.js";
import { sessionQueueSummaries } from "./session-queue-summaries.js";
import {
  reportableProcessState,
  resolveRecoveredGroupForDelivery,
  resumeRecoveredGroup,
} from "./session-recovered-queue.js";
import { buildThinkingOptions } from "./session-thinking-options.js";
import { actingUsername, principalFor } from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import type { EventBus } from "../watcher/index.js";
import { resolveExistingSessionIdentity } from "./session-existing-identity.js";
import type { SessionReaderFactory } from "../sessions/types.js";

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

function isApprovalAuditLogEnabled(deps: SessionsDeps): boolean {
  return (
    deps.serverSettingsService?.getSetting("approvalAuditLogEnabled") === true
  );
}

interface InputResponseBody {
  requestId: string;
  response: "approve" | "approve_accept_edits" | "deny" | string;
  answers?: UserQuestionAnswers;
  feedback?: string;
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

  /**
   * The transcript's last non-progress row with a uuid, read once the process
   * has stopped: every row up to it belongs to a rewind recorded now, and the
   * resumed continuation is written after it.
   */
  const readRewindBoundRowId = async (
    project: Project,
    sessionId: string,
    projectId: UrlProjectId,
    providerName: ProviderName,
  ): Promise<string | undefined> => {
    const resolved = await findSessionListSummaryAcrossProviders(
      project,
      sessionId,
      projectId,
      providerResolutionDeps(deps),
      providerName,
    );
    return resolved
      ? readSessionRewindBoundRowId(
          resolved.source.reader,
          resolved.nativeSessionId,
          projectId,
        )
      : undefined;
  };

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
      scanner: deps.scanner,
      providerDeps: providerResolutionDeps(deps),
    });
    if (!identity) {
      return c.json({ error: "Session not found" }, 404);
    }
    const previousWorkingProjectId =
      metadata?.workingProjectId ?? identity.workingProjectId;
    const transcriptProjectId = identity.transcriptProjectId;

    const storedWorkingProjectId =
      targetProjectId === transcriptProjectId ? undefined : targetProjectId;
    const storedTranscriptProjectId =
      targetProjectId === transcriptProjectId ? undefined : transcriptProjectId;

    await deps.sessionMetadataService.setWorkingProject(
      sessionId,
      storedWorkingProjectId,
      storedTranscriptProjectId,
    );
    deps.projectQueueScheduler?.sessionProjectChanged(
      previousWorkingProjectId,
      targetProjectId,
    );

    deps.eventBus?.emit({
      type: "session-metadata-changed",
      sessionId,
      projectId: targetProjectId,
      transcriptProjectId: storedTranscriptProjectId ?? null,
      timestamp: new Date().toISOString(),
    });

    return c.json({
      updated: true,
      projectId: targetProjectId,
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

  registerSessionResumeRoutes(routes, deps, {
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

  type RewindCut = {
    kind: "after-user-turn" | "before-user-turn";
    sourceMessageId: string;
  };

  type RewindFailure = { ok: false; error: string; status: 400 | 404 | 409 };
  type RewindSuccess = {
    ok: true;
    /** Null when the cut was already the tail and nothing was dropped. */
    record: SessionRewindRecord | null;
    cutMessageId: string;
    processAborted: boolean;
  };

  /** A session as one rewind command read it, shared by its steps. */
  type RewindSource = {
    providerName: ProviderName;
    process: Process | undefined;
    session: Session | null;
  };

  const isRewindProvider = (providerName: ProviderName): boolean =>
    isClaudeSdkProviderName(providerName);

  const resolveRewindProvider = async (
    project: Project,
    projectId: UrlProjectId,
    sessionId: string,
  ): Promise<{ providerName: ProviderName; process: Process | undefined }> => {
    const process = deps.supervisor.getProcessForSession(sessionId);
    const metadataProvider = deps.sessionMetadataService?.getProvider(
      sessionId,
    ) as ProviderName | undefined;
    let providerName = process?.provider ?? metadataProvider;
    if (!providerName) {
      const summary = await findSessionListSummaryAcrossProviders(
        project,
        sessionId,
        projectId,
        providerResolutionDeps(deps),
        undefined,
      );
      providerName = summary?.source.provider ?? project.provider;
    }
    return { providerName, process };
  };

  /**
   * Drop everything after `cutMessageId` from the live conversation: record
   * the rewind, arm it for the next resume, and stop the live process so that
   * resume happens. The transcript file is untouched; the reader groups the
   * dropped rows from the record.
   */
  const rewindSessionToCut = async (input: {
    project: Project;
    projectId: UrlProjectId;
    sessionId: string;
    cutMessageId: string;
    cutTurnIndex: number;
    reason: SessionRewindReason;
    clearloopId?: string;
    clearloopIteration?: number;
    clearloopTotal?: number;
    clearloopPrompt?: string;
    /** The session as the caller just resolved it; absent loads it here. */
    source?: RewindSource;
  }): Promise<RewindFailure | RewindSuccess> => {
    const { project, projectId, sessionId } = input;
    const { providerName, process } =
      input.source ??
      (await resolveRewindProvider(project, projectId, sessionId));
    if (!isRewindProvider(providerName)) {
      return {
        ok: false,
        error: `${providerName} does not support same-session rewind`,
        status: 409,
      };
    }
    if (deps.externalTracker?.isExternal(sessionId)) {
      return {
        ok: false,
        error: "The session is being written by another process",
        status: 409,
      };
    }
    if (
      process &&
      (process.state.type === "in-turn" ||
        process.state.type === "waiting-input")
    ) {
      return {
        ok: false,
        error:
          "Rewind is available after the current response completes. Nothing was changed.",
        status: 409,
      };
    }
    if (process && process.getDeferredQueueSummary().length > 0) {
      return {
        ok: false,
        error:
          "Cancel or deliver the queued messages before rewinding. Nothing was changed.",
        status: 409,
      };
    }
    const session = input.source
      ? input.source.session
      : await loadRestartSourceSession(
          project,
          sessionId,
          projectId,
          providerName,
          process,
        );
    if (!session) {
      return { ok: false, error: "Session not found", status: 404 };
    }
    const cutIndex = session.messages.findIndex(
      (message) =>
        messageId(message) === input.cutMessageId && !message.rewoundGroupId,
    );
    if (cutIndex < 0) {
      return {
        ok: false,
        error: "The rewind cut is no longer in the session",
        status: 409,
      };
    }
    let droppedTurnCount = 0;
    let droppedFromMessageId: string | undefined;
    let droppedPromptIds: string[] = [];
    for (let index = cutIndex + 1; index < session.messages.length; index++) {
      const message = session.messages[index];
      if (!message || message.rewoundGroupId) continue;
      if (isRealUserTurn(message)) {
        droppedTurnCount += 1;
        const id = messageId(message);
        if (id) {
          droppedFromMessageId ??= id;
          droppedPromptIds.push(id);
        }
      }
    }
    const hasTail = session.messages
      .slice(cutIndex + 1)
      .some(
        (message) => !message.rewoundGroupId && Boolean(messageId(message)),
      );
    if (!hasTail) {
      return {
        ok: true,
        record: null,
        cutMessageId: input.cutMessageId,
        processAborted: false,
      };
    }
    // The drop guard protects a hand-picked `/clear N` from discarding what
    // the user never saw. A clearloop iteration is discarded whole by
    // contract, task notifications and absorbed queued messages included.
    if (droppedTurnCount > 1 || input.reason === "clearloop") {
      droppedPromptIds = [];
    }

    let processAborted = false;
    if (process) {
      await deps.supervisor.abortSessionWithVerification(sessionId);
      processAborted = true;
    }
    const droppedThroughMessageId = await readRewindBoundRowId(
      project,
      sessionId,
      projectId,
      providerName,
    );
    if (!droppedThroughMessageId) {
      console.warn(
        `Rewind of ${sessionId} found no transcript rows on disk; its group falls back to timestamps`,
      );
    }
    const record: SessionRewindRecord = {
      id: randomUUID(),
      at: new Date().toISOString(),
      cutMessageId: input.cutMessageId,
      cutTurnIndex: input.cutTurnIndex,
      ...(droppedFromMessageId ? { droppedFromMessageId } : {}),
      ...(droppedThroughMessageId ? { droppedThroughMessageId } : {}),
      droppedTurnCount,
      reason: input.reason,
      ...(input.clearloopId ? { clearloopId: input.clearloopId } : {}),
      ...(input.clearloopIteration !== undefined
        ? { clearloopIteration: input.clearloopIteration }
        : {}),
      ...(input.clearloopTotal !== undefined
        ? { clearloopTotal: input.clearloopTotal }
        : {}),
      ...(input.clearloopPrompt
        ? { clearloopPrompt: input.clearloopPrompt }
        : {}),
    };
    await deps.sessionMetadataService?.addRewindRecord(sessionId, record, {
      recordId: record.id,
      cutMessageId: input.cutMessageId,
      ...(droppedPromptIds.length === 1
        ? { dropsTurnPromptId: droppedPromptIds[0] }
        : {}),
    });
    deps.eventBus?.emit({
      type: "session-metadata-changed",
      sessionId,
      projectId,
      rewindRecord: record,
      timestamp: new Date().toISOString(),
    });
    return {
      ok: true,
      record,
      cutMessageId: input.cutMessageId,
      processAborted,
    };
  };

  /** Resolve a turn-relative cut to the provider chain entry it keeps. */
  const resolveRewindCut = (
    source: RewindSource & { session: Session },
    sessionId: string,
    cut: RewindCut,
  ):
    | RewindFailure
    | { ok: true; cutMessageId: string; cutTurnIndex: number } => {
    const { providerName, process, session } = source;
    // Numbering spans the full sequence, cleared turns included, but a cut
    // inside a cleared span is a tree hop whose UI is unspecified; refuse it
    // (topics/session-rewind.md § Vocabulary).
    const sourceMessage = session.messages.find(
      (message) => messageId(message) === cut.sourceMessageId,
    );
    if (sourceMessage?.rewoundGroupId) {
      return {
        ok: false,
        error:
          "That turn is inside a cleared span; rewinding into cleared history is not supported yet",
        status: 409,
      };
    }
    const messages = session.messages.filter(
      (message) =>
        (message as { subtype?: unknown }).subtype !== "rewound_group",
    );
    const sourceIsBusy = Boolean(
      deps.externalTracker?.isExternal(sessionId) ||
        process?.state.type === "in-turn" ||
        process?.state.type === "waiting-input",
    );
    const boundary =
      cut.kind === "before-user-turn"
        ? resolveForkBeforeBoundary(messages, cut.sourceMessageId, providerName)
        : resolveForkAfterBoundary(
            messages,
            cut.sourceMessageId,
            sourceIsBusy,
            providerName,
          );
    if ("error" in boundary) {
      return { ok: false, error: boundary.error, status: boundary.status };
    }
    if (boundary.providerBoundary?.kind !== "message") {
      return {
        ok: false,
        error: "Same-session rewind needs a Claude transcript boundary",
        status: 409,
      };
    }
    // The kept turn's stamped ordinal is the record's N: the same number the
    // turn menu shows, so `/clear N` and the label agree by construction.
    // A before cut keeps the previous turn on the source's chain, which a
    // clear may have put well below N−1. The boundary above already refused
    // non-turns; a kept turn that still has no stamp came from an
    // unnormalized history and has no N to record.
    const keptTurn =
      cut.kind === "before-user-turn" && sourceMessage
        ? precedingChainTurn(messages, sourceMessage)
        : sourceMessage;
    const cutTurnIndex = turnIndexOf(keptTurn);
    if (cutTurnIndex === undefined) {
      return {
        ok: false,
        error: "That message is not a user turn",
        status: 409,
      };
    }
    return {
      ok: true,
      cutMessageId: boundary.providerBoundary.messageId,
      cutTurnIndex,
    };
  };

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

  /**
   * The user turn a typed rewind command names: turn `N`, or the session's
   * last real turn when the command gave no number. Queued commands resolve
   * this at dispatch, so `/clearloop 3: p` queued now loops over whatever the
   * tail is when the project finally goes quiet.
   */
  const typedTurnSourceMessageId = (
    session: Session,
    turnIndex: number | undefined,
  ): RewindFailure | { ok: true; sourceMessageId: string } => {
    const turns = session.messages.filter(
      (message) =>
        !message.rewoundGroupId && turnIndexOf(message) !== undefined,
    );
    const target =
      turnIndex === undefined
        ? turns[turns.length - 1]
        : turns.find((message) => turnIndexOf(message) === turnIndex);
    if (!target) {
      return {
        ok: false,
        error:
          turnIndex === undefined
            ? "The session has no turns to rewind to"
            : `Turn ${turnIndex} is not in the session`,
        status: 409,
      };
    }
    const id = messageId(target);
    if (!id) {
      return { ok: false, error: "That turn has no id", status: 409 };
    }
    return { ok: true, sourceMessageId: id };
  };

  /**
   * The one server operation behind `/clear N` and `/clearloop`, whether the
   * composer sent it or Project Queue dispatched it: refuse what rewind cannot
   * do, read the session once, resolve the kept turn, then rewind or start the
   * loop (topics/session-rewind.md).
   */
  const runRewindCommand = async (input: {
    project: Project;
    projectId: UrlProjectId;
    sessionId: string;
    /** An explicit cut, or typed turn N (the last real turn when absent). */
    target: { cut: RewindCut } | { turnIndex?: number };
    action:
      | { name: "clear" }
      | {
          name: "clearloop";
          prompt: string;
          total: number;
          commandText: string;
          patient: boolean;
        };
  }): Promise<
    | RewindFailure
    | { ok: true; rewind: RewindSuccess }
    | {
        ok: true;
        job: Awaited<ReturnType<ClearloopService["start"]>>;
      }
  > => {
    const { project, projectId, sessionId, action } = input;
    const clearloopService = deps.clearloopService;
    if (action.name === "clear" && clearloopService?.isRunning(sessionId)) {
      return {
        ok: false,
        error: "Cancel the running /clearloop before rewinding",
        status: 409,
      };
    }
    const { providerName, process } = await resolveRewindProvider(
      project,
      projectId,
      sessionId,
    );
    if (!isRewindProvider(providerName)) {
      return {
        ok: false,
        error: `${providerName} does not support same-session rewind`,
        status: 409,
      };
    }
    const session = await loadRestartSourceSession(
      project,
      sessionId,
      projectId,
      providerName,
      process,
    );
    if (!session) {
      return { ok: false, error: "Session not found", status: 404 };
    }
    const source = { providerName, process, session };
    let cut: RewindCut;
    if ("cut" in input.target) {
      cut = input.target.cut;
    } else {
      const typed = typedTurnSourceMessageId(session, input.target.turnIndex);
      if (!typed.ok) return typed;
      cut = { kind: "after-user-turn", sourceMessageId: typed.sourceMessageId };
    }
    const resolved = resolveRewindCut(source, sessionId, cut);
    if (!resolved.ok) return resolved;
    if (action.name === "clear") {
      const rewind = await rewindSessionToCut({
        project,
        projectId,
        sessionId,
        cutMessageId: resolved.cutMessageId,
        cutTurnIndex: resolved.cutTurnIndex,
        reason: "clear",
        source,
      });
      return rewind.ok ? { ok: true, rewind } : rewind;
    }
    if (!clearloopService) {
      return { ok: false, error: "clearloop is not available", status: 404 };
    }
    try {
      const job = await clearloopService.start(sessionId, projectId, {
        cutMessageId: resolved.cutMessageId,
        cutTurnIndex: resolved.cutTurnIndex,
        prompt: action.prompt,
        total: action.total,
        commandText: action.commandText,
        ...(action.patient ? { patient: true } : {}),
      });
      return { ok: true, job };
    } catch (error) {
      if (error instanceof ClearloopConflictError) {
        return { ok: false, error: error.message, status: 409 };
      }
      throw error;
    }
  };

  // Route tests supply a partial scheduler; the runner is optional like the
  // other scheduler hooks this module calls.
  deps.projectQueueScheduler?.setYaCommandRunner?.({
    run: async ({ sessionId, projectId, command, commandText }) => {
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
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");
    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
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
      const projectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }
      if (!deps.clearloopService) {
        return c.json({ error: "clearloop is not available" }, 404);
      }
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

  // POST /api/sessions/:sessionId/messages - Queue message
  routes.post("/sessions/:sessionId/messages", async (c) => {
    const sessionId = c.req.param("sessionId");

    const process = deps.supervisor.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ error: "No active process for session" }, 404);
    }

    let body: StartSessionBody & { deferred?: boolean };
    try {
      body = await c.req.json<StartSessionBody & { deferred?: boolean }>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (namesRouterSelection(body)) {
      return c.json(
        {
          error:
            "Router account selection is only supported when creating a session; resumed sessions retain their pin",
        },
        400,
      );
    }

    const modeError = permissionModeError(body.mode);
    if (modeError) {
      return c.json({ error: modeError }, 400);
    }

    if (!hasSessionMessageContent(body)) {
      return c.json({ error: "Message is required" }, 400);
    }

    const serverTimestamp = Date.now();
    const userMessage: UserMessage = {
      text: body.message,
      images: body.images,
      documents: body.documents,
      attachments: body.attachments,
      mode: body.mode,
      tempId: body.tempId,
      metadata: buildUserMessageMetadata(
        body,
        serverTimestamp,
        body.deferred ? "deferred" : "direct",
        actingUsername(c),
      ),
    };

    if (
      userMessage.metadata?.turnEffort &&
      process.provider !== "codex" &&
      !isClaudeSdkProviderName(process.provider)
    ) {
      return c.json(
        { error: "This provider does not support one-turn effort modifiers" },
        400,
      );
    }

    // Check if process is terminated
    if (process.isTerminated) {
      return c.json(
        {
          error: "Process terminated",
          reason: process.terminationReason,
        },
        410,
      ); // 410 Gone
    }

    // Invalidate speculative idle work before any provider-native command or
    // delivery preparation can await.
    process.noteInputIntent();

    // Past the request-shape guards this turn is delivered or queued, so it
    // counts here rather than at each of the branches below.
    void deps.userUsageService?.recordTurn(actingUsername(c), userMessage.text);

    // Provider-native slash commands (e.g. Codex `/compact`) are dispatched
    // through the provider's own protocol rather than delivered as turn text the
    // model would never interpret. Claude's `/compact` reports handled:false and
    // falls through to normal delivery so the SDK handles it as a regular turn
    // (and any trailing focus instructions reach the SDK verbatim). Native
    // controls stay out-of-band except explicitly queued compaction, which
    // must retain its selected delivery boundary.
    const parsed = parseSlashCommandSubmission(body.message);
    if (parsed?.name === "compact" && body.deferred) {
      const refusal = await prepareQueuedCompaction(
        process,
        userMessage,
        parsed.argument,
      );
      if (refusal) return c.json({ error: refusal.message }, refusal.status);
    }
    if (parsed && !userMessage.queuedCompact) {
      const providerResult = await dispatchProviderCommand(
        process,
        parsed,
        body.tempId,
        deps.sessionMetadataService,
      );
      if (providerResult.handled) {
        if (providerResult.error) {
          return c.json(
            { error: providerResult.error, reason: providerResult.error },
            409,
          );
        }
        return c.json({ queued: true, serverTimestamp });
      }
    }

    // Uploads arriving outside the composer follow this choice in "auto".
    process.noteBusySendAction(userMessage);

    // Retained for response compatibility. YA no longer chooses an implicit
    // model-specific threshold; only an explicit per-model setting can trigger
    // early compaction.
    const compactQueued = false;

    // Deferred messages stay server-side until Process reaches a safe delivery
    // boundary. If the process is already idle, Process can accept them now.
    if (
      body.deferred ||
      process.queuedCompactionBlocksInput ||
      (userMessage.metadata?.turnEffort && process.state.type !== "idle")
    ) {
      const deferredResult = await deferSessionInput(process, userMessage, {
        mode: body.mode,
      });
      if (!deferredResult.success) {
        return c.json(
          {
            error: "Failed to queue message",
            reason: deferredResult.error,
          },
          410,
        );
      }
      return c.json({
        queued: true,
        deferred: deferredResult.deferred,
        promoted: deferredResult.promoted,
        position: deferredResult.position,
        deferredMessages: sessionQueueSummaries(deps, sessionId, process),
        serverTimestamp,
      });
    }

    const { thinking, effort } = buildThinkingOptions(body);

    const metadataProvider = deps.sessionMetadataService?.getProvider(
      sessionId,
    ) as ProviderName | undefined;
    const metadataExecutorError = retiredExecutorError(
      deps.sessionMetadataService?.getExecutor(sessionId),
    );
    if (metadataExecutorError) {
      return c.json({ error: metadataExecutorError }, 400);
    }
    const executorError = retiredExecutorError(body.executor);
    if (executorError) {
      return c.json({ error: executorError }, 400);
    }

    const model =
      body.model && body.model !== "default"
        ? body.model
        : (process.resolvedModel ?? process.model);
    const serviceTier = normalizeOptionalServiceTier(body.serviceTier);
    const requestedProvider =
      metadataProvider ?? body.provider ?? process.provider;

    // Per-model preemptive-compaction threshold (task 029). The route holds the
    // settings; the Supervisor stays settings-agnostic. Key strictly by the YA
    // model id: the alias the user picked this turn, else the live requested
    // alias, else the alias persisted at launch (survives restart), else the
    // provider's reported→YA-id helper for sessions YA didn't start. No family
    // fallback. See topics/provider-abstraction.md § Per-model settings keying.
    const yaModelId =
      body.model ??
      process.requestedModel ??
      deps.sessionMetadataService?.getRequestedModel(sessionId) ??
      getProvider(requestedProvider)?.yaModelIdForReported?.(
        process.resolvedModel,
      );
    const compactSettings = resolveCompactModelSettings(deps, {
      provider: requestedProvider,
      yaModelId,
    });

    // Use queueMessageToSession which handles thinking mode changes
    // If thinking mode changed, it will restart the process automatically
    const queueGlobalInstructions = getGlobalInstructions();
    const result = await deps.supervisor.queueMessageToSession(
      sessionId,
      process.projectPath,
      userMessage,
      body.mode,
      {
        model,
        serviceTier,
        thinking,
        effort,
        providerName: requestedProvider,
        globalInstructions: queueGlobalInstructions,
        permissions: body.permissions,
        ...compactSettings,
      },
    );

    if (!result.success) {
      return c.json(
        {
          error: "Failed to queue message",
          reason: result.error,
        },
        410,
      ); // 410 Gone - process is no longer available
    }

    return c.json({
      queued: true,
      compactQueued,
      restarted: result.restarted,
      processId: result.process?.id,
      serverTimestamp,
    });
  });

  // DELETE /api/sessions/:sessionId/recovered-queue/:queueId - Delete a
  // restart-paused patient queue entry by durable queue id.
  routes.delete("/sessions/:sessionId/recovered-queue/:queueId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const queueId = c.req.param("queueId");
    const service = deps.sessionQueuePersistenceService;
    if (!service) {
      return c.json({ error: "Session queue persistence unavailable" }, 503);
    }

    const item = service
      .listSession(sessionId)
      .find((candidate) => candidate.id === queueId);
    if (item?.kind !== "patient" || item.status !== "paused-after-restart") {
      return c.json({ error: "Recovered queued message not found" }, 404);
    }

    await service.deleteItem(queueId);
    return c.json({
      deleted: true,
      deferredMessages: sessionQueueSummaries(
        deps,
        sessionId,
        deps.supervisor.getProcessForSession(sessionId),
      ),
    });
  });

  const recoveredQueueDeps = {
    sessionQueuePersistenceService: deps.sessionQueuePersistenceService,
    sessionMetadataService: deps.sessionMetadataService,
    supervisor: deps.supervisor,
    getGlobalInstructions,
  };

  // POST /api/sessions/:sessionId/recovered-queue/:queueId/resume - Move
  // restart-paused patient queue entries back into the live patient queue,
  // through the requested entry: resuming a non-head entry also resumes every
  // recovered entry before it, so compose order is preserved.
  routes.post(
    "/sessions/:sessionId/recovered-queue/:queueId/resume",
    async (c) => {
      const sessionId = c.req.param("sessionId");
      const queueId = c.req.param("queueId");
      const resolved = await resolveRecoveredGroupForDelivery(
        recoveredQueueDeps,
        sessionId,
        queueId,
        "Drain or cancel newer queued messages before resuming recovered work.",
      );
      if (!resolved.ok) {
        return c.json(resolved.body, resolved.status);
      }
      const { process, group } = resolved;

      const { last, error } = await resumeRecoveredGroup(process, group, {
        promoteIfReady: true,
      });
      if (error || !last) {
        return c.json(
          {
            error: "Failed to resume recovered queued message",
            reason: error,
            deferredMessages: sessionQueueSummaries(deps, sessionId, process),
          },
          409,
        );
      }

      await process.waitForPatientQueuePersistenceIdle();
      return c.json({
        resumed: true,
        resumedCount: group.length,
        deferred: last.deferred,
        promoted: last.promoted,
        position: last.position,
        processId: process.id,
        processState: reportableProcessState(process),
        permissionMode: process.permissionMode,
        appliedPermissionMode: process.appliedPermissionMode,
        modeVersion: process.modeVersion,
        recapAfterSeconds: process.recapAfterSeconds,
        deferredMessages: sessionQueueSummaries(deps, sessionId, process),
        serverTimestamp: Date.now(),
      });
    },
  );

  // POST /api/sessions/:sessionId/recovered-queue/:queueId/steer - Steer a
  // restart-paused patient queue entry into the session now, without waiting
  // for verified quiet: the entry and every recovered or live patient entry
  // composed before it rejoin the live queue and steer in compose order.
  routes.post(
    "/sessions/:sessionId/recovered-queue/:queueId/steer",
    async (c) => {
      const sessionId = c.req.param("sessionId");
      const queueId = c.req.param("queueId");
      const resolved = await resolveRecoveredGroupForDelivery(
        recoveredQueueDeps,
        sessionId,
        queueId,
        "Drain or cancel newer queued messages before steering recovered work.",
      );
      if (!resolved.ok) {
        return c.json(resolved.body, resolved.status);
      }
      const { process, group } = resolved;

      const { lastMessage, error } = await resumeRecoveredGroup(
        process,
        group,
        { promoteIfReady: false },
      );
      if (error || !lastMessage?.tempId) {
        return c.json(
          {
            error: "Failed to steer recovered queued message",
            reason: error,
            deferredMessages: sessionQueueSummaries(deps, sessionId, process),
          },
          409,
        );
      }

      const steerResult = process.steerPatientDeferredMessagesThrough(
        lastMessage.tempId,
      );
      if (!steerResult.success) {
        return c.json(
          {
            error:
              steerResult.error ?? "Failed to steer recovered queued message",
            deferredMessages: sessionQueueSummaries(deps, sessionId, process),
          },
          409,
        );
      }

      await process.waitForPatientQueuePersistenceIdle();
      return c.json({
        steered: true,
        count: steerResult.steered,
        processId: process.id,
        processState: reportableProcessState(process),
        permissionMode: process.permissionMode,
        appliedPermissionMode: process.appliedPermissionMode,
        modeVersion: process.modeVersion,
        recapAfterSeconds: process.recapAfterSeconds,
        deferredMessages: sessionQueueSummaries(deps, sessionId, process),
        serverTimestamp: Date.now(),
      });
    },
  );

  // DELETE /api/sessions/:sessionId/deferred/:tempId - Cancel a deferred message
  routes.delete("/sessions/:sessionId/deferred/:tempId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const tempId = c.req.param("tempId");

    const process = deps.supervisor.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ error: "No active process for session" }, 404);
    }

    const cancelled = process.cancelDeferredMessage(tempId);
    if (!cancelled) {
      return c.json({ error: "Deferred message not found" }, 404);
    }

    await process.waitForPatientQueuePersistenceIdle();
    return c.json({ cancelled: true });
  });

  // DELETE /api/sessions/:sessionId/steering/:tempId - Cancel a sent steering
  // message that has not yet been consumed by the provider.
  routes.delete("/sessions/:sessionId/steering/:tempId", async (c) => {
    const sessionId = c.req.param("sessionId");
    const tempId = c.req.param("tempId");

    const process = deps.supervisor.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ error: "No active process for session" }, 404);
    }

    const cancelled = process.cancelUnconfirmedSteerMessage(tempId);
    if (!cancelled) {
      return c.json(
        { error: "Steering message already acted on or not found" },
        404,
      );
    }

    return c.json({ cancelled: true });
  });

  // POST /api/sessions/:sessionId/deferred/:tempId/steer - Steer a patient
  // queued message, and every patient entry ahead of it, into the session now.
  routes.post("/sessions/:sessionId/deferred/:tempId/steer", async (c) => {
    const sessionId = c.req.param("sessionId");
    const tempId = c.req.param("tempId");

    const process = deps.supervisor.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ error: "No active process for session" }, 404);
    }

    const result = process.steerPatientDeferredMessagesThrough(tempId);
    if (!result.success) {
      const status = result.error === "Deferred message not found" ? 404 : 409;
      return c.json({ error: result.error }, status);
    }

    await process.waitForPatientQueuePersistenceIdle();
    return c.json({
      steered: true,
      count: result.steered,
      // Include any still-paused recovered entries so the client's list does
      // not lose their chips when a live entry is steered.
      deferredMessages: sessionQueueSummaries(deps, sessionId, process),
    });
  });

  // POST /api/sessions/:sessionId/deferred/:tempId/deliver-without-compaction
  // - Release a patient item held for compact-first delivery so it delivers at
  // its ordinary boundary without compacting.
  routes.post(
    "/sessions/:sessionId/deferred/:tempId/deliver-without-compaction",
    async (c) => {
      const sessionId = c.req.param("sessionId");
      const tempId = c.req.param("tempId");

      const process = deps.supervisor.getProcessForSession(sessionId);
      if (!process) {
        return c.json({ error: "No active process for session" }, 404);
      }
      if (!deps.supervisor.deliverPatientWithoutCompaction(process, tempId)) {
        return c.json({ error: "No compact-first queued message found" }, 404);
      }
      return c.json({
        released: true,
        deferredMessages: sessionQueueSummaries(deps, sessionId, process),
      });
    },
  );

  // PUT /api/sessions/:sessionId/mode - Update permission mode without sending a message
  routes.put("/sessions/:sessionId/mode", async (c) => {
    const sessionId = c.req.param("sessionId");
    const body = await c.req.json<{ mode: PermissionMode }>();

    if (!body.mode) {
      return c.json({ error: "mode is required" }, 400);
    }
    const modeError = permissionModeError(body.mode);
    if (modeError) {
      return c.json({ error: modeError }, 400);
    }

    const process = deps.supervisor.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ error: "No active process for session" }, 404);
    }

    process.setPermissionMode(body.mode);

    return c.json({
      permissionMode: process.permissionMode,
      appliedPermissionMode: process.appliedPermissionMode,
      modeVersion: process.modeVersion,
    });
  });

  // GET /api/sessions/:sessionId/pending-input - Get pending input request
  routes.get("/sessions/:sessionId/pending-input", async (c) => {
    const sessionId = c.req.param("sessionId");

    const process = deps.supervisor.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ request: null });
    }

    // Use getPendingInputRequest which works for both mock and real SDK
    const request = process.getPendingInputRequest();
    return c.json({ request });
  });

  // GET /api/sessions/:sessionId/process - Get process info for a session
  routes.get("/sessions/:sessionId/process", async (c) => {
    const sessionId = c.req.param("sessionId");

    const process = deps.supervisor.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ process: null });
    }

    return c.json({ process: process.getInfo() });
  });

  // POST /api/sessions/:sessionId/input - Respond to input request
  routes.post("/sessions/:sessionId/input", async (c) => {
    const sessionId = c.req.param("sessionId");

    const process = deps.supervisor.getProcessForSession(sessionId);
    if (!process) {
      return c.json({ error: "No active process for session" }, 404);
    }

    let body: InputResponseBody;
    try {
      body = await c.req.json<InputResponseBody>();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }

    if (!body.requestId || !body.response) {
      return c.json({ error: "requestId and response are required" }, 400);
    }

    // Handle approve_accept_edits: approve and switch permission mode
    const isApproveAcceptEdits = body.response === "approve_accept_edits";

    // Normalize response to approve/deny
    const normalizedResponse =
      body.response === "approve" ||
      body.response === "allow" ||
      body.response === "approve_accept_edits"
        ? "approve"
        : "deny";

    const requestBefore = process.getPendingInputRequest();
    const permissionModeBefore = process.permissionMode;

    if (process.state.type !== "waiting-input") {
      if (isApprovalAuditLogEnabled(deps)) {
        try {
          await appendApprovalAuditLog(deps.dataDir, {
            timestamp: new Date().toISOString(),
            sessionId,
            processId: process.id,
            provider: process.provider,
            requestId: body.requestId,
            request: requestBefore,
            response: body.response,
            normalizedResponse,
            answers: body.answers,
            feedback: body.feedback,
            accepted: false,
            failure: "No pending input request",
            permissionModeBefore,
            permissionModeAfter: process.permissionMode,
          });
        } catch (error) {
          console.warn("[approval-audit] Failed to append audit log:", error);
        }
      }
      return c.json({ error: "No pending input request" }, 400);
    }

    // Call respondToInput which resolves the SDK's canUseTool promise
    const accepted = process.respondToInput(
      body.requestId,
      normalizedResponse,
      body.answers,
      body.feedback,
    );

    if (!accepted) {
      if (isApprovalAuditLogEnabled(deps)) {
        try {
          await appendApprovalAuditLog(deps.dataDir, {
            timestamp: new Date().toISOString(),
            sessionId,
            processId: process.id,
            provider: process.provider,
            requestId: body.requestId,
            request: requestBefore,
            response: body.response,
            normalizedResponse,
            answers: body.answers,
            feedback: body.feedback,
            accepted: false,
            failure: "Invalid request ID or no pending request",
            permissionModeBefore,
            permissionModeAfter: process.permissionMode,
          });
        } catch (error) {
          console.warn("[approval-audit] Failed to append audit log:", error);
        }
      }
      return c.json({ error: "Invalid request ID or no pending request" }, 400);
    }

    // Preserve a concurrently selected Bypass policy: this narrower legacy
    // combined action must not overwrite the user's newer standing choice.
    if (
      isApproveAcceptEdits &&
      process.permissionMode !== "bypassPermissions"
    ) {
      process.setPermissionMode("acceptEdits");
    }

    const pendingInputRequest = process.getPendingInputRequest();
    if (isApprovalAuditLogEnabled(deps)) {
      try {
        await appendApprovalAuditLog(deps.dataDir, {
          timestamp: new Date().toISOString(),
          sessionId,
          processId: process.id,
          provider: process.provider,
          requestId: body.requestId,
          request: requestBefore,
          response: body.response,
          normalizedResponse,
          answers: body.answers,
          feedback: body.feedback,
          accepted: true,
          permissionModeBefore,
          permissionModeAfter: process.permissionMode,
        });
      } catch (error) {
        console.warn("[approval-audit] Failed to append audit log:", error);
      }
    }

    return c.json({ accepted: true, pendingInputRequest });
  });

  registerSessionMetadataRoutes(routes, deps);

  registerSessionCloneRoute(routes, deps, {
    creationForRequest,
    storedIdentityFor,
    successorTarget,
  });

  return routes;
}
