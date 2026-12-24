import {
  type ProviderName,
  type ThinkingOption,
  isThinkingOption,
  isUrlProjectId,
} from "@yep-anywhere/shared";
import type { Hono } from "hono";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { createSessionCreationRequests } from "./session-creation-requests.js";
import {
  forkTitleWithOrdinal,
  normalizeRestartTitleCandidate,
} from "../sessions/session-successor-titles.js";
import {
  inheritedWorkingProject,
  releaseFailedForkNumber,
  type createNewSessionRecorder,
} from "../sessions/session-launch-metadata.js";
import {
  inheritedSandboxSettings,
  sandboxWorkingProjectPath,
} from "../sessions/session-sandbox-inheritance.js";
import { findSessionListSummaryAcrossProviders } from "../sessions/provider-resolution.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { ProviderForkBoundary } from "../sdk/providers/types.js";
import {
  type Supervisor,
  ForkSettingsPersistenceError,
} from "../supervisor/Supervisor.js";
import { RouterUnavailable } from "../services/AgentAuthRouter.js";
import {
  providerResolutionDeps,
  type SessionProviderResolutionDeps,
} from "./session-provider-resolution.js";
import type { createSuccessorProjectGuard } from "./session-mutation-guards.js";
import { actingUsername } from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import type { createRestartSourceSessionLoader } from "./session-restart-source.js";
import {
  resolveForkAfterBoundary,
  resolveForkBeforeBoundary,
} from "./session-fork-boundary.js";

type SessionForkKind =
  | "clone-latest-complete"
  | "before-user-turn"
  | "after-user-turn";

/** What the fork route reads from the sessions route deps. */
export interface SessionForkRouteDeps extends SessionProviderResolutionDeps {
  supervisor: Supervisor;
  scanner: ProjectScanner;
  sessionMetadataService?: SessionMetadataService;
  userUsageService?: UserUsageService;
  externalTracker?: Pick<ExternalSessionTracker, "isExternal">;
}

/** The sessions route factory's closures the fork route calls. */
export interface SessionForkRouteClosures {
  creationForRequest: ReturnType<
    typeof createSessionCreationRequests
  >["creationForRequest"];
  loadRestartSourceSession: ReturnType<typeof createRestartSourceSessionLoader>;
  recordNewSession: ReturnType<typeof createNewSessionRecorder>;
  successorTarget: ReturnType<typeof createSuccessorProjectGuard>;
}

/**
 * `POST .../sessions/:sessionId/fork`. Registered at the route's old position
 * in the sessions route factory so route order is unchanged.
 */
export function registerSessionForkRoute(
  routes: Hono,
  deps: SessionForkRouteDeps,
  closures: SessionForkRouteClosures,
): void {
  const {
    creationForRequest,
    loadRestartSourceSession,
    recordNewSession,
    successorTarget,
  } = closures;

  // POST /api/projects/:projectId/sessions/:sessionId/fork
  // Fork the provider transcript into a new resumable session without
  // starting a process or sending any message ("fork from here" / rewind).
  // The forked session opens cold; the next user send resumes it normally.
  routes.post("/projects/:projectId/sessions/:sessionId/fork", async (c) => {
    const projectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");

    if (!isUrlProjectId(projectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    const target = await successorTarget(c, projectId, sessionId);
    if (target.refusal) return target.refusal;
    const project = await deps.scanner.getOrCreateProject(projectId);
    if (!project) {
      return c.json({ error: "Project not found or path does not exist" }, 404);
    }

    let body: {
      forkKind?: unknown;
      sourceMessageId?: unknown;
      upToMessageId?: unknown;
      thinking?: unknown;
      creationProvenance?: unknown;
    } = {};
    try {
      const parsed = await c.req.json<unknown>();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      body = parsed as typeof body;
    } catch {
      // Body is optional; full-transcript fork.
    }
    let forkThinking: ThinkingOption | undefined;
    if (body.thinking !== undefined) {
      if (!isThinkingOption(body.thinking)) {
        return c.json(
          { error: "thinking must be off, auto, or on:<effort level>" },
          400,
        );
      }
      forkThinking = body.thinking;
    }
    const hasIntentFields =
      body.forkKind !== undefined || body.sourceMessageId !== undefined;
    if (hasIntentFields && body.upToMessageId !== undefined) {
      return c.json(
        {
          error:
            "forkKind/sourceMessageId cannot be combined with upToMessageId",
        },
        400,
      );
    }
    const forkKind =
      body.forkKind === "clone-latest-complete" ||
      body.forkKind === "before-user-turn" ||
      body.forkKind === "after-user-turn"
        ? (body.forkKind as SessionForkKind)
        : undefined;
    if (hasIntentFields && !forkKind) {
      return c.json({ error: "Invalid forkKind" }, 400);
    }
    const sourceMessageId =
      typeof body.sourceMessageId === "string" && body.sourceMessageId.trim()
        ? body.sourceMessageId.trim()
        : undefined;
    if (
      (forkKind === "before-user-turn" || forkKind === "after-user-turn") &&
      !sourceMessageId
    ) {
      return c.json({ error: "sourceMessageId is required" }, 400);
    }
    if (forkKind === "clone-latest-complete" && sourceMessageId) {
      return c.json(
        { error: "clone-latest-complete does not accept sourceMessageId" },
        400,
      );
    }
    const upToMessageId =
      typeof body.upToMessageId === "string" && body.upToMessageId
        ? body.upToMessageId
        : undefined;

    const metadataProvider = deps.sessionMetadataService?.getProvider(
      sessionId,
    ) as ProviderName | undefined;
    const sourceProcess = deps.supervisor.getProcessForSession(sessionId);
    const sessionSummaryResult = await findSessionListSummaryAcrossProviders(
      project,
      sessionId,
      projectId,
      providerResolutionDeps(deps),
      sourceProcess?.provider ?? metadataProvider,
    );
    const sessionSummary = sessionSummaryResult?.summary ?? null;
    const providerName =
      sourceProcess?.provider ??
      metadataProvider ??
      sessionSummaryResult?.source.provider ??
      project.provider;
    if (!deps.supervisor.supportsForkSession(providerName)) {
      return c.json(
        { error: `${providerName} does not support transcript fork` },
        400,
      );
    }

    const sourceIsBusy = Boolean(
      deps.externalTracker?.isExternal(sessionId) ||
        sourceProcess?.state.type === "in-turn" ||
        sourceProcess?.state.type === "waiting-input",
    );
    let providerBoundary: ProviderForkBoundary | undefined;
    let retainedThroughMessageId: string | undefined;
    if (forkKind === "clone-latest-complete" && sourceIsBusy) {
      return c.json(
        {
          error:
            "Clone is available after the current response completes. No new session was created and the source is unchanged.",
        },
        409,
      );
    }
    if (
      (forkKind === "before-user-turn" || forkKind === "after-user-turn") &&
      sourceMessageId
    ) {
      const sourceSession = await loadRestartSourceSession(
        project,
        sessionId,
        projectId,
        providerName,
        sourceProcess,
      );
      if (!sourceSession) {
        return c.json({ error: "Source session not found" }, 404);
      }
      const boundary =
        forkKind === "before-user-turn"
          ? resolveForkBeforeBoundary(
              sourceSession.messages,
              sourceMessageId,
              providerName,
            )
          : resolveForkAfterBoundary(
              sourceSession.messages,
              sourceMessageId,
              sourceIsBusy,
              providerName,
            );
      if ("error" in boundary) {
        return c.json({ error: boundary.error }, boundary.status);
      }
      if (!boundary.providerBoundary) {
        return c.json(
          { error: "Completed turn provider boundary is unavailable" },
          409,
        );
      }
      providerBoundary = boundary.providerBoundary;
      retainedThroughMessageId = boundary.retainedThroughMessageId;
    }

    const originalMetadata =
      deps.sessionMetadataService?.getMetadata?.(sessionId);
    const forkProjectPath = sandboxWorkingProjectPath(
      originalMetadata,
      project.path,
    );
    let baseTitle = normalizeRestartTitleCandidate(
      originalMetadata?.customTitle,
    );
    if (!baseTitle) {
      baseTitle = normalizeRestartTitleCandidate(sessionSummary?.title);
    }
    const titlePrefix = forkKind === "clone-latest-complete" ? "Clone" : "Fork";
    const claimed = baseTitle
      ? await deps.sessionMetadataService?.nextForkOrdinal(sessionId)
      : undefined;
    const forkLineageRootId =
      claimed?.lineageRootId ??
      deps.sessionMetadataService?.forkLineageRoot(sessionId) ??
      sessionId;
    const forkTitle = baseTitle
      ? forkTitleWithOrdinal(baseTitle, claimed?.ordinal ?? 1, titlePrefix)
      : undefined;

    let fork: Awaited<ReturnType<Supervisor["forkSession"]>>;
    try {
      fork = await deps.supervisor.forkSession({
        creation: creationForRequest(c, body.creationProvenance),
        sessionId,
        projectPath: forkProjectPath,
        workingProjectId: inheritedWorkingProject(originalMetadata, projectId),
        providerName,
        upToMessageId,
        boundary: providerBoundary,
        title: forkTitle,
        ...(forkThinking !== undefined
          ? { launchOverrides: { thinking: forkThinking } }
          : {}),
        ...inheritedSandboxSettings(originalMetadata),
      });
    } catch (error) {
      await releaseFailedForkNumber(
        deps.sessionMetadataService,
        claimed,
        error,
      );
      getLogger().warn(
        {
          event: "session_fork_failed",
          sessionId,
          projectId,
          providerName,
          forkKind: forkKind ?? null,
          sourceMessageId: sourceMessageId ?? null,
          retainedThroughMessageId: retainedThroughMessageId ?? null,
          upToMessageId,
          error: error instanceof Error ? error.message : String(error),
        },
        "Transcript fork failed",
      );
      if (error instanceof ForkSettingsPersistenceError)
        return c.json(
          { error: error.message, sessionId: error.sessionId, projectId },
          error.status as 409 | 500,
        );
      // A copy of a pinned session that could not keep its account.
      if (error instanceof RouterUnavailable) {
        return c.json({ error: error.message }, 409);
      }
      return c.json(
        hasIntentFields && !(error instanceof ForkSettingsPersistenceError)
          ? {
              error:
                "No new session was created. The source session is unchanged. Try again after the selected response completes.",
              detail:
                error instanceof Error
                  ? error.message
                  : "Transcript fork failed",
            }
          : {
              error:
                error instanceof Error
                  ? error.message
                  : "Transcript fork failed",
            },
        500,
      );
    }

    void deps.userUsageService?.recordSession(actingUsername(c));
    await recordNewSession(
      fork.sessionId,
      { forkLineageRootId },
      { title: forkTitle, forkedFromSessionId: sessionId },
    );

    return c.json({
      sessionId: fork.sessionId,
      projectId,
      provider: providerName,
      title: forkTitle,
      forkedFrom: sessionId,
      upToMessageId,
      ...(forkKind ? { forkKind } : {}),
      ...(sourceMessageId ? { sourceMessageId } : {}),
      ...(retainedThroughMessageId ? { retainedThroughMessageId } : {}),
    });
  });
}
