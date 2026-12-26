import {
  ALL_PERMISSION_MODES,
  type ProviderName,
  type TranscriptDisplayObject,
  isUrlProjectId,
} from "@yep-anywhere/shared";
import { randomUUID } from "node:crypto";
import type { Hono } from "hono";
import { getLogger } from "../logging/logger.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { createSessionCreationRequests } from "./session-creation-requests.js";
import { normalizeRestartTitleCandidate } from "../sessions/session-successor-titles.js";
import type { createNewSessionRecorder } from "../sessions/session-launch-metadata.js";
import { sandboxWorkingProjectPath } from "../sessions/session-sandbox-inheritance.js";
import type { PermissionMode } from "../sdk/types.js";
import { resolveInheritedForkModel } from "../sdk/providers/types.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { routedSessionUnsupportedMessage } from "../supervisor/routed-session-copies.js";
import type { CompactModelSettingsDeps } from "../sessions/session-compact-thresholds.js";
import { actingUsername } from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import type { EventBus } from "../watcher/index.js";
import type { createRestartSourceSessionLoader } from "./session-restart-source.js";
import { resolveForkAfterBoundary } from "./session-fork-boundary.js";
import { ForkSummaryJob } from "./session-fork-summary-job.js";
import type { SessionProviderResolutionDeps } from "./session-provider-resolution.js";
import { findSessionWorkProjectId } from "./session-folder-lookup.js";

/** What the fork-summary routes read from the sessions route deps. */
export interface SessionForkSummaryRouteDeps
  extends CompactModelSettingsDeps,
    SessionProviderResolutionDeps {
  signal?: AbortSignal;
  supervisor: Supervisor;
  scanner: ProjectScanner;
  sessionMetadataService?: SessionMetadataService;
  userUsageService?: UserUsageService;
  eventBus?: EventBus;
}

/** The sessions route factory's closures the fork-summary routes call. */
export interface SessionForkSummaryRouteClosures {
  creationForRequest: ReturnType<
    typeof createSessionCreationRequests
  >["creationForRequest"];
  getGlobalInstructions: () => string | undefined;
  isRoutedSession: (sessionId: string) => boolean;
  loadRestartSourceSession: ReturnType<typeof createRestartSourceSessionLoader>;
  recordNewSession: ReturnType<typeof createNewSessionRecorder>;
}

/**
 * `POST .../sessions/:sessionId/fork-summary`, `POST .../:objectId/cancel` and
 * `PATCH .../:objectId`, with the one map of running jobs they share: a job is
 * removed when it settles or cannot be recorded. Registered once, at the
 * routes' old position in the sessions route factory.
 */
export function registerSessionForkSummaryRoutes(
  routes: Hono,
  deps: SessionForkSummaryRouteDeps,
  closures: SessionForkSummaryRouteClosures,
): void {
  const {
    creationForRequest,
    getGlobalInstructions,
    isRoutedSession,
    loadRestartSourceSession,
    recordNewSession,
  } = closures;

  const activeForkSummaryJobs = new Map<
    string,
    { objectId: string; abortController: AbortController }
  >();
  const emitTranscriptDisplayObjects = (sessionId: string): void => {
    deps.eventBus?.emit({
      type: "session-metadata-changed",
      sessionId,
      transcriptDisplayObjects:
        deps.sessionMetadataService?.getTranscriptDisplayObjects(sessionId) ??
        [],
      timestamp: new Date().toISOString(),
    });
  };

  // POST /api/projects/:projectId/sessions/:sessionId/fork-summary
  // Start a server-owned whole-context fork-after-summary job. The response
  // returns after durable job creation; generation continues independently of
  // the requesting client connection.
  routes.post(
    "/projects/:projectId/sessions/:sessionId/fork-summary",
    async (c) => {
      const requestedProjectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      // Its summary step calls the provider directly, without the pin.
      if (isRoutedSession(sessionId)) {
        return c.json(
          { error: routedSessionUnsupportedMessage("Fork with summary") },
          409,
        );
      }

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
        return c.json(
          { error: "Project not found or path does not exist" },
          404,
        );
      }

      let body: {
        sourceMessageId?: unknown;
        instructions?: unknown;
        mode?: unknown;
        autoOpenWhenReady?: unknown;
      };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const sourceMessageId =
        typeof body.sourceMessageId === "string" && body.sourceMessageId.trim()
          ? body.sourceMessageId.trim()
          : undefined;
      if (!sourceMessageId) {
        return c.json({ error: "sourceMessageId is required" }, 400);
      }
      if (
        body.mode !== undefined &&
        (typeof body.mode !== "string" ||
          !ALL_PERMISSION_MODES.includes(body.mode as PermissionMode))
      ) {
        return c.json({ error: "Invalid permission mode" }, 400);
      }
      if (
        body.autoOpenWhenReady !== undefined &&
        typeof body.autoOpenWhenReady !== "boolean"
      ) {
        return c.json({ error: "autoOpenWhenReady must be a boolean" }, 400);
      }
      const mode = body.mode as PermissionMode | undefined;
      const instructions =
        typeof body.instructions === "string" ? body.instructions : undefined;
      const autoOpenWhenReady = body.autoOpenWhenReady === true;

      const metadataProvider = deps.sessionMetadataService?.getProvider(
        sessionId,
      ) as ProviderName | undefined;
      const sourceProcess = deps.supervisor.getProcessForSession(sessionId);
      const providerName =
        metadataProvider ?? sourceProcess?.provider ?? project.provider;
      if (!deps.supervisor.supportsForkSession(providerName)) {
        return c.json(
          { error: `${providerName} does not support transcript fork` },
          400,
        );
      }
      if (!deps.sessionMetadataService) {
        return c.json({ error: "Session metadata service not available" }, 503);
      }
      const originalMetadata =
        deps.sessionMetadataService.getMetadata?.(sessionId);
      const sourceProjectPath = sandboxWorkingProjectPath(
        originalMetadata,
        project.path,
      );
      if (activeForkSummaryJobs.has(sessionId)) {
        return c.json(
          { error: "A fork summary is already generating for this session" },
          409,
        );
      }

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
      const boundary = resolveForkAfterBoundary(
        sourceSession.messages,
        sourceMessageId,
        sourceProcess?.state.type === "in-turn" ||
          sourceProcess?.state.type === "waiting-input",
        providerName,
      );
      if ("error" in boundary) {
        return c.json({ error: boundary.error }, boundary.status);
      }

      const displayObject: TranscriptDisplayObject = {
        id: randomUUID(),
        kind: "fork-summary",
        createdAt: new Date().toISOString(),
        placementAfterMessageId: boundary.placementAfterMessageId,
        sourceMessageId,
        retainedThroughMessageId: boundary.retainedThroughMessageId,
        status: "generating",
        autoOpenWhenReady: autoOpenWhenReady || undefined,
      };
      const abortController = new AbortController();
      activeForkSummaryJobs.set(sessionId, {
        objectId: displayObject.id,
        abortController,
      });
      try {
        await deps.sessionMetadataService.addTranscriptDisplayObject(
          sessionId,
          displayObject,
        );
      } catch (error) {
        activeForkSummaryJobs.delete(sessionId);
        throw error;
      }
      emitTranscriptDisplayObjects(sessionId);

      const job = new ForkSummaryJob(
        {
          ...deps,
          sessionMetadataService: deps.sessionMetadataService,
          getGlobalInstructions,
          recordNewSession,
          announceDisplayObjects: emitTranscriptDisplayObjects,
        },
        {
          sessionId,
          projectId,
          providerName,
          sourceMessageId,
          sourceProjectPath,
          metadata: originalMetadata,
          boundary,
          displayObjectId: displayObject.id,
          baseTitle: normalizeRestartTitleCandidate(
            originalMetadata?.customTitle ?? sourceSession.title,
          ),
          // Recorded whether or not the target takes a fork number.
          forkLineageRootId:
            deps.sessionMetadataService.forkLineageRoot(sessionId),
          instructions,
          mode,
          requestedModel: resolveInheritedForkModel(
            deps.sessionMetadataService.getRequestedModel(sessionId),
            sourceProcess?.resolvedModel,
            sourceSession.model,
            sourceProcess?.model,
          ),
          signal: abortController.signal,
          actor: actingUsername(c),
          targetCreation: () => creationForRequest(c, undefined),
        },
      );
      void job
        .run()
        .finally(() => {
          const active = activeForkSummaryJobs.get(sessionId);
          if (active?.objectId === displayObject.id) {
            activeForkSummaryJobs.delete(sessionId);
          }
        })
        .catch((error) => {
          getLogger().error(
            {
              event: "fork_after_summary_unhandled_failure",
              sessionId,
              projectId,
              providerName,
              sourceMessageId,
              error: error instanceof Error ? error.message : String(error),
            },
            "Fork-after-summary job escaped its guarded workflow",
          );
        });

      return c.json({ displayObject }, 202);
    },
  );

  routes.post(
    "/projects/:projectId/sessions/:sessionId/fork-summary/:objectId/cancel",
    async (c) => {
      const projectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      const objectId = c.req.param("objectId");
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }
      const active = activeForkSummaryJobs.get(sessionId);
      const object = deps.sessionMetadataService
        ?.getTranscriptDisplayObjects(sessionId)
        .find((candidate) => candidate.id === objectId);
      if (!object) {
        return c.json({ error: "Transcript display object not found" }, 404);
      }
      if (active?.objectId === objectId && object.status === "generating") {
        active.abortController.abort();
      } else if (object.status !== "error") {
        return c.json({ error: "Fork summary job is not active" }, 409);
      }
      await deps.sessionMetadataService?.removeTranscriptDisplayObject(
        sessionId,
        objectId,
      );
      emitTranscriptDisplayObjects(sessionId);
      return c.json({
        transcriptDisplayObjects:
          deps.sessionMetadataService?.getTranscriptDisplayObjects(sessionId) ??
          [],
      });
    },
  );

  routes.patch(
    "/projects/:projectId/sessions/:sessionId/fork-summary/:objectId",
    async (c) => {
      const projectId = c.req.param("projectId");
      const sessionId = c.req.param("sessionId");
      const objectId = c.req.param("objectId");
      if (!isUrlProjectId(projectId)) {
        return c.json({ error: "Invalid project ID format" }, 400);
      }
      if (!deps.sessionMetadataService) {
        return c.json({ error: "Session metadata service not available" }, 503);
      }
      let body: { autoOpenWhenReady?: unknown; action?: unknown };
      try {
        body = await c.req.json();
      } catch {
        return c.json({ error: "Invalid JSON body" }, 400);
      }
      const action =
        body.action === "opened" || body.action === "clicked"
          ? body.action
          : undefined;
      if (
        body.autoOpenWhenReady !== undefined &&
        typeof body.autoOpenWhenReady !== "boolean"
      ) {
        return c.json({ error: "autoOpenWhenReady must be a boolean" }, 400);
      }
      if (body.action !== undefined && !action) {
        return c.json({ error: "action must be opened or clicked" }, 400);
      }
      const now = new Date().toISOString();
      const updated =
        await deps.sessionMetadataService.updateTranscriptDisplayObject(
          sessionId,
          objectId,
          (object) =>
            object.kind !== "fork-summary"
              ? object
              : {
                  ...object,
                  ...(typeof body.autoOpenWhenReady === "boolean"
                    ? { autoOpenWhenReady: body.autoOpenWhenReady || undefined }
                    : {}),
                  ...(action === "opened" ? { openedAt: now } : {}),
                  ...(action === "clicked" ? { clickedAt: now } : {}),
                },
        );
      if (!updated) {
        return c.json({ error: "Transcript display object not found" }, 404);
      }
      emitTranscriptDisplayObjects(sessionId);
      return c.json({
        displayObject: updated,
        transcriptDisplayObjects:
          deps.sessionMetadataService.getTranscriptDisplayObjects(sessionId),
      });
    },
  );
}
