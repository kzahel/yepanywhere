import {
  type ProviderName,
  type ThinkingOption,
  type UrlProjectId,
  isThinkingOption,
  isUrlProjectId,
} from "@yep-anywhere/shared";
import type { Context, Hono } from "hono";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/index.js";
import { listedProjectId } from "../metadata/session-working-project.js";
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
import type { Supervisor } from "../supervisor/Supervisor.js";
import { successorWorktreeOwner } from "../supervisor/session-launch-folder.js";
import { ForkSettingsPersistenceError } from "../supervisor/session-copy-types.js";
import type { Message } from "../supervisor/types.js";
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
import { openSessionWorkProject } from "./session-work-project.js";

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

interface SessionForkRequest {
  creationProvenance: unknown;
  thinking: ThinkingOption | undefined;
  /** The client named a fork kind or a source message, not a raw cut point. */
  hasIntentFields: boolean;
  forkKind: SessionForkKind | undefined;
  sourceMessageId: string | undefined;
  upToMessageId: string | undefined;
}

function isSessionForkKind(value: unknown): value is SessionForkKind {
  return (
    value === "clone-latest-complete" ||
    value === "before-user-turn" ||
    value === "after-user-turn"
  );
}

function parseSessionForkRequest(body: {
  forkKind?: unknown;
  sourceMessageId?: unknown;
  upToMessageId?: unknown;
  thinking?: unknown;
  creationProvenance?: unknown;
}): SessionForkRequest | { error: string } {
  if (body.thinking !== undefined && !isThinkingOption(body.thinking)) {
    return { error: "thinking must be off, auto, or on:<effort level>" };
  }
  const hasIntentFields =
    body.forkKind !== undefined || body.sourceMessageId !== undefined;
  if (hasIntentFields && body.upToMessageId !== undefined) {
    return {
      error: "forkKind/sourceMessageId cannot be combined with upToMessageId",
    };
  }
  const forkKind = isSessionForkKind(body.forkKind) ? body.forkKind : undefined;
  if (hasIntentFields && !forkKind) {
    return { error: "Invalid forkKind" };
  }
  const sourceMessageId =
    typeof body.sourceMessageId === "string" && body.sourceMessageId.trim()
      ? body.sourceMessageId.trim()
      : undefined;
  if (forkKind && forkKind !== "clone-latest-complete" && !sourceMessageId) {
    return { error: "sourceMessageId is required" };
  }
  if (forkKind === "clone-latest-complete" && sourceMessageId) {
    return { error: "clone-latest-complete does not accept sourceMessageId" };
  }
  return {
    creationProvenance: body.creationProvenance,
    thinking: body.thinking,
    hasIntentFields,
    forkKind,
    sourceMessageId,
    upToMessageId:
      typeof body.upToMessageId === "string" && body.upToMessageId
        ? body.upToMessageId
        : undefined,
  };
}

/** The provider cut point beside a named turn of the source session. */
function resolveTurnForkBoundary(
  messages: Message[],
  forkKind: "before-user-turn" | "after-user-turn",
  sourceMessageId: string,
  sourceIsBusy: boolean,
  providerName: ProviderName,
):
  | { providerBoundary: ProviderForkBoundary; retainedThroughMessageId: string }
  | { error: string; status: 400 | 404 | 409 } {
  const boundary =
    forkKind === "before-user-turn"
      ? resolveForkBeforeBoundary(messages, sourceMessageId, providerName)
      : resolveForkAfterBoundary(
          messages,
          sourceMessageId,
          sourceIsBusy,
          providerName,
        );
  if ("error" in boundary) return boundary;
  const { providerBoundary, retainedThroughMessageId } = boundary;
  if (!providerBoundary) {
    return {
      error: "Completed turn provider boundary is unavailable",
      status: 409,
    };
  }
  return { providerBoundary, retainedThroughMessageId };
}

/** Numbers the fork within its lineage and titles it from its source. */
async function claimForkTitle(
  service: SessionMetadataService | undefined,
  sessionId: string,
  forkKind: SessionForkKind | undefined,
  sourceTitles: readonly (string | null | undefined)[],
) {
  let baseTitle: string | undefined;
  for (const title of sourceTitles) {
    baseTitle ||= normalizeRestartTitleCandidate(title);
  }
  const claimed = baseTitle
    ? await service?.nextForkOrdinal(sessionId)
    : undefined;
  return {
    claimed,
    forkLineageRootId:
      claimed?.lineageRootId ??
      service?.forkLineageRoot(sessionId) ??
      sessionId,
    forkTitle: baseTitle
      ? forkTitleWithOrdinal(
          baseTitle,
          claimed?.ordinal ?? 1,
          forkKind === "clone-latest-complete" ? "Clone" : "Fork",
        )
      : undefined,
  };
}

function forkFailureResponse(
  c: Context,
  error: unknown,
  projectId: UrlProjectId,
  hasIntentFields: boolean,
) {
  if (error instanceof ForkSettingsPersistenceError)
    return c.json(
      { error: error.message, sessionId: error.sessionId, projectId },
      error.status as 409 | 500,
    );
  // A copy of a pinned session that could not keep its account.
  if (error instanceof RouterUnavailable) {
    return c.json({ error: error.message }, 409);
  }
  const detail =
    error instanceof Error ? error.message : "Transcript fork failed";
  return c.json(
    hasIntentFields
      ? {
          error:
            "No new session was created. The source session is unchanged. Try again after the selected response completes.",
          detail,
        }
      : { error: detail },
    500,
  );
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
    const requestedProjectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");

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

    let body: Parameters<typeof parseSessionForkRequest>[0] = {};
    try {
      const parsed = await c.req.json<unknown>();
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      body = parsed as typeof body;
    } catch {
      // Body is optional; full-transcript fork.
    }
    const request = parseSessionForkRequest(body);
    if ("error" in request) {
      return c.json({ error: request.error }, 400);
    }
    const { forkKind, sourceMessageId, upToMessageId } = request;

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
    if (forkKind === "clone-latest-complete" && sourceIsBusy) {
      return c.json(
        {
          error:
            "Clone is available after the current response completes. No new session was created and the source is unchanged.",
        },
        409,
      );
    }
    let providerBoundary: ProviderForkBoundary | undefined;
    let retainedThroughMessageId: string | undefined;
    if (forkKind && forkKind !== "clone-latest-complete" && sourceMessageId) {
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
      const boundary = resolveTurnForkBoundary(
        sourceSession.messages,
        forkKind,
        sourceMessageId,
        sourceIsBusy,
        providerName,
      );
      if ("error" in boundary) {
        return c.json({ error: boundary.error }, boundary.status);
      }
      ({ providerBoundary, retainedThroughMessageId } = boundary);
    }

    const originalMetadata =
      deps.sessionMetadataService?.getMetadata?.(sessionId);
    const forkProjectPath = sandboxWorkingProjectPath(
      originalMetadata,
      project.path,
    );
    const worktreeOf = successorWorktreeOwner(
      originalMetadata,
      projectId,
      forkProjectPath,
    );
    const { claimed, forkLineageRootId, forkTitle } = await claimForkTitle(
      deps.sessionMetadataService,
      sessionId,
      forkKind,
      [originalMetadata?.customTitle, sessionSummaryResult?.summary?.title],
    );

    let fork: Awaited<ReturnType<Supervisor["forkSession"]>>;
    try {
      fork = await deps.supervisor.forkSession({
        creation: creationForRequest(c, request.creationProvenance),
        sessionId,
        projectPath: forkProjectPath,
        worktreeOf,
        worktreeOwner: work.worktreeOwner,
        workingProjectId: inheritedWorkingProject(originalMetadata, projectId),
        providerName,
        upToMessageId,
        boundary: providerBoundary,
        title: forkTitle,
        ...(request.thinking !== undefined
          ? { launchOverrides: { thinking: request.thinking } }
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
      return forkFailureResponse(
        c,
        error,
        listedProjectId(deps.sessionMetadataService, worktreeOf ?? projectId),
        request.hasIntentFields,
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
      projectId: listedProjectId(
        deps.sessionMetadataService,
        worktreeOf ?? projectId,
      ),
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
