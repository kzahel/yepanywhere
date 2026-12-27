import { type ProviderName, isUrlProjectId } from "@yep-anywhere/shared";
import type { Hono } from "hono";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { generatedRetitleCandidate } from "../sessions/session-successor-titles.js";
import {
  inheritedWorkingProject,
  type createNewSessionRecorder,
} from "../sessions/session-launch-metadata.js";
import {
  inheritedSandboxSettings,
  sandboxWorkingProjectPath,
} from "../sessions/session-sandbox-inheritance.js";
import {
  findSessionListSummaryAcrossProviders,
  findSessionSummaryAcrossProviders,
} from "../sessions/provider-resolution.js";
import { resolveInheritedForkModel } from "../sdk/providers/types.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { lostWorktree } from "../core-api/worktree-target.js";
import { successorWorktreeOwner } from "../supervisor/session-launch-folder.js";
import { routedSessionUnsupportedMessage } from "../supervisor/routed-session-copies.js";
import { forkSummarySource } from "../supervisor/fork-summary-source.js";
import {
  providerResolutionDeps,
  type SessionProviderResolutionDeps,
} from "./session-provider-resolution.js";
import { openSessionWorkProject } from "./session-work-project.js";

/** What the retitle route reads from the sessions route deps. */
export interface SessionRetitleRouteDeps extends SessionProviderResolutionDeps {
  supervisor: Supervisor;
  scanner: ProjectScanner;
  sessionMetadataService?: SessionMetadataService;
}

/** The sessions route factory's closures the retitle route calls. */
export interface SessionRetitleRouteClosures {
  getGlobalInstructions: () => string | undefined;
  isRoutedSession: (sessionId: string) => boolean;
  recordNewSession: ReturnType<typeof createNewSessionRecorder>;
}

/**
 * `POST .../sessions/:sessionId/retitle`. Registered at the route's old
 * position in the sessions route factory so route order is unchanged.
 */
export function registerSessionRetitleRoute(
  routes: Hono,
  deps: SessionRetitleRouteDeps,
  closures: SessionRetitleRouteClosures,
): void {
  const { getGlobalInstructions, isRoutedSession, recordNewSession } = closures;

  // POST /api/projects/:projectId/sessions/:sessionId/retitle
  // Generate a proposed session title through an archived helper fork. This
  // never updates the source session title; the client must explicitly accept
  // the returned proposal through the ordinary metadata update route.
  routes.post("/projects/:projectId/sessions/:sessionId/retitle", async (c) => {
    const requestedProjectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");
    if (isRoutedSession(sessionId)) {
      return c.json(
        { error: routedSessionUnsupportedMessage("Title generation") },
        409,
      );
    }

    if (!isUrlProjectId(requestedProjectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    const work = await openSessionWorkProject(
      deps,
      sessionId,
      requestedProjectId,
    );
    if ("refusal" in work) {
      return c.json(work.refusal.body, work.refusal.status);
    }
    const { projectId, project } = work;
    if (!deps.sessionMetadataService) {
      return c.json({ error: "Session metadata service not available" }, 503);
    }

    let body: { currentTitle?: unknown; lengthTarget?: unknown } = {};
    try {
      body = await c.req.json();
    } catch {
      // Body is optional.
    }

    const currentTitle =
      typeof body.currentTitle === "string"
        ? body.currentTitle.trim().slice(0, 200)
        : undefined;
    let lengthTarget: number | undefined;
    if (body.lengthTarget !== undefined) {
      if (
        typeof body.lengthTarget !== "number" ||
        !Number.isInteger(body.lengthTarget) ||
        body.lengthTarget < 20 ||
        body.lengthTarget > 132
      ) {
        return c.json(
          { error: "lengthTarget must be an integer between 20 and 132" },
          400,
        );
      }
      lengthTarget = body.lengthTarget;
    }

    const metadataProvider = deps.sessionMetadataService.getProvider(
      sessionId,
    ) as ProviderName | undefined;
    let sourceProcess = deps.supervisor.getProcessForSession(sessionId);
    const liveSourceProcess =
      sourceProcess && !sourceProcess.isTerminated ? sourceProcess : undefined;
    const sessionSummaryResult = await findSessionListSummaryAcrossProviders(
      project,
      sessionId,
      projectId,
      providerResolutionDeps(deps),
      liveSourceProcess?.provider ?? metadataProvider,
    );
    const providerName =
      liveSourceProcess?.provider ??
      metadataProvider ??
      sessionSummaryResult?.source.provider ??
      sourceProcess?.provider ??
      project.provider;
    if (!deps.supervisor.supportsForkSession(providerName)) {
      return c.json(
        { error: `${providerName} does not support transcript fork` },
        400,
      );
    }

    let requestedModel = resolveInheritedForkModel(
      deps.sessionMetadataService.getRequestedModel(sessionId),
      liveSourceProcess?.resolvedModel,
      liveSourceProcess?.model,
    );
    if (!requestedModel && providerName !== "codex-oss") {
      const fullSummary = await findSessionSummaryAcrossProviders(
        project,
        sessionId,
        projectId,
        providerResolutionDeps(deps),
        providerName,
      );
      requestedModel = resolveInheritedForkModel(
        deps.sessionMetadataService.getRequestedModel(sessionId),
        fullSummary?.summary.model,
      );
    }
    const sourceMetadata = deps.sessionMetadataService.getMetadata?.(sessionId);
    const sourceProjectPath = sandboxWorkingProjectPath(
      sourceMetadata,
      project.path,
    );
    const promptSuggestionMode = sourceMetadata?.promptSuggestionMode;
    const recapAfterSeconds = sourceMetadata?.recapAfterSeconds;
    const abortController = new AbortController();
    const abortFromRequest = () => abortController.abort();
    if (c.req.raw.signal.aborted) {
      abortController.abort();
    } else {
      c.req.raw.signal.addEventListener("abort", abortFromRequest, {
        once: true,
      });
    }

    let generatorSessionId: string | undefined;
    try {
      if (!liveSourceProcess) {
        sourceProcess = await deps.supervisor.reactivateSession(
          sourceProjectPath,
          sessionId,
          undefined,
          {
            model:
              requestedModel && requestedModel !== "default"
                ? requestedModel
                : undefined,
            providerName,
            ...inheritedSandboxSettings(sourceMetadata),
            globalInstructions: getGlobalInstructions(),
            promptSuggestionMode,
            recapAfterSeconds,
          },
          { requestedOverrides: {} },
        );
        requestedModel = resolveInheritedForkModel(
          requestedModel,
          sourceProcess.resolvedModel,
          sourceProcess.model,
        );
      }

      const generator = await deps.supervisor.forkSession({
        creation: {
          context: {
            owner: { kind: "superuser" },
            source: { kind: "internal", reason: "retitle" },
          },
          authorize: async () => {
            if (deps.signal?.aborted || abortController.signal.aborted)
              throw new Error("Summary job was cancelled");
          },
        },
        sessionId,
        projectPath: sourceProjectPath,
        worktreeOf: successorWorktreeOwner(
          sourceMetadata,
          projectId,
          sourceProjectPath,
        ),
        worktreeOwner: work.worktreeOwner,
        workingProjectId: inheritedWorkingProject(sourceMetadata, projectId),
        providerName,
        title: "Retitle generator",
        ...inheritedSandboxSettings(sourceMetadata),
      });
      generatorSessionId = generator.sessionId;
      requestedModel =
        generator.launchSettings?.requestedModel ?? requestedModel;
      await recordNewSession(
        generator.sessionId,
        {},
        {
          title: "Retitle generator",
          archived: true,
          forkedFromSessionId: sessionId,
        },
      );
      if (abortController.signal.aborted) {
        throw new DOMException("Retitle cancelled", "AbortError");
      }

      const generated = await deps.supervisor.generateSummary(
        providerName,
        {
          purpose: "session-retitle",
          strategy: "fork",
          ...forkSummarySource(generator),
          cwd: sourceProjectPath,
          model: requestedModel,
          currentTitle,
          lengthTarget,
          signal: abortController.signal,
        },
        work.worktreeOwner,
      );
      const title = generatedRetitleCandidate(generated.text);
      if (!title) {
        throw new Error("Retitle generation returned empty title");
      }
      return c.json({ title, generatorSessionId: generator.sessionId });
    } catch (error) {
      const cancelled =
        abortController.signal.aborted ||
        (error instanceof DOMException && error.name === "AbortError");
      const message =
        error instanceof Error ? error.message : "Retitle generation failed";
      getLogger().warn(
        {
          event: cancelled
            ? "session_retitle_cancelled"
            : "session_retitle_failed",
          sessionId,
          projectId,
          providerName,
          generatorSessionId,
          error: message,
        },
        cancelled ? "Session retitle cancelled" : "Session retitle failed",
      );
      return c.json(
        { error: message },
        cancelled ? 400 : lostWorktree(error) ? 409 : 500,
      );
    } finally {
      c.req.raw.signal.removeEventListener("abort", abortFromRequest);
      abortController.abort();
    }
  });
}
