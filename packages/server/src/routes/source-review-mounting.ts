import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import type { SessionMetadataService } from "../metadata/index.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { ReviewCaptureService } from "../review/ReviewCaptureService.js";
import { ReviewCommentService } from "../review/ReviewCommentService.js";
import { ReviewResponseObserver } from "../review/ReviewResponseObserver.js";
import { createSupervisorReviewLauncher } from "../review/reviewSessionLauncher.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import { reviewLaunchDefaults } from "../sessions/derived-launch-sources.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { EventBus } from "../watcher/index.js";
import { createReviewCommentsRoutes } from "./review-comments.js";
import { createReviewInboxRoutes } from "./review-inbox.js";
import { createReviewSubmissionsRoutes } from "./review-submissions.js";
import { listedProjectId } from "../metadata/session-working-project.js";
import type { UrlProjectId } from "@yep-anywhere/shared";

/** The AppOptions services source review reads. */
interface SourceReviewMountOptions {
  eventBus?: EventBus;
  sessionMetadataService?: SessionMetadataService;
  serverSettingsService?: ServerSettingsService;
  modelInfoService?: ModelInfoService;
}

/** createApp locals source review reads. */
interface SourceReviewMountDeps {
  scanner: ProjectScanner;
  supervisor: Supervisor;
  projectStoragePolicy: ProjectStoragePolicy;
  sessionReadLifetime: AbortController;
}

/**
 * Builds the source-review stores, watches idle sessions for review responses
 * and mounts the comment, submission and inbox routes.
 */
export function mountSourceReviewRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: SourceReviewMountOptions,
  {
    scanner,
    supervisor,
    projectStoragePolicy,
    sessionReadLifetime,
  }: SourceReviewMountDeps,
): void {
  // Source-review draft comments (topic: source-review-to-session)
  const reviewCaptureService = new ReviewCaptureService({
    storagePolicy: projectStoragePolicy,
  });
  const reviewCommentService = new ReviewCommentService({
    captureWriter: reviewCaptureService,
    storagePolicy: projectStoragePolicy,
    listProjectPaths: async () =>
      (await scanner.listProjects({ worktrees: "separate" })).map(
        (project) => project.path,
      ),
  });
  projectStoragePolicy.registerTransitionParticipant(reviewCommentService);
  const sourceReviewSubmissionsEnabled = () =>
    options.serverSettingsService?.getSetting(
      "sourceReviewSubmissionsEnabled",
    ) ?? false;
  const reviewResponseObserver = new ReviewResponseObserver(
    reviewCommentService,
  );
  options.eventBus?.subscribe((event) => {
    if (event.type === "process-state-changed" && event.activity === "idle") {
      if (!sourceReviewSubmissionsEnabled()) return;
      const activeProcess = supervisor.getProcessForSession(event.sessionId);
      if (activeProcess) {
        void reviewResponseObserver
          .observeIdle(activeProcess)
          .then((results) => {
            const submissionIds = (results ?? [])
              .filter((result) => result.status === "ingested")
              .map((result) => result.submissionId);
            if (submissionIds.length > 0) {
              options.eventBus?.emit({
                type: "review-response-changed",
                projectId: activeProcess.projectId,
                submissionIds,
                timestamp: new Date().toISOString(),
              });
            }
          })
          .catch((error) => {
            console.warn(
              `[sourceReviewResponseTurns] Could not inspect review responses for ${event.sessionId}:`,
              error,
            );
          });
      }
      return;
    }
    if (event.type === "process-terminated") {
      reviewResponseObserver.forget(event.processId);
      return;
    }
  });
  app.route(
    "/api/projects",
    createReviewCommentsRoutes({
      signal: sessionReadLifetime.signal,
      scanner,
      service: reviewCommentService,
      launcher: createSupervisorReviewLauncher(
        supervisor,
        async (projectPath, submissionId, acceptance) => {
          const saved = await reviewCommentService.acceptSubmission(
            projectPath,
            {
              submissionId,
              ...acceptance,
              responseTurnLimit:
                options.serverSettingsService?.getSetting(
                  "sourceReviewResponseTurns",
                ) ?? 8,
            },
          );
          if (!saved)
            throw new Error("Review submission association is unavailable");
        },
        options.sessionMetadataService?.creations,
        reviewLaunchDefaults(options),
      ),
      isSubmissionsEnabled: sourceReviewSubmissionsEnabled,
      getResponseTurnLimit: () =>
        options.serverSettingsService?.getSetting(
          "sourceReviewResponseTurns",
        ) ?? 8,
    }),
  );
  app.route(
    "/api/projects",
    createReviewSubmissionsRoutes({
      scanner,
      service: reviewCommentService,
      captureReader: reviewCaptureService,
      isEnabled: sourceReviewSubmissionsEnabled,
    }),
  );
  app.route(
    "/api",
    createReviewInboxRoutes({
      scanner,
      inbox: reviewCommentService.inbox,
      isEnabled: sourceReviewSubmissionsEnabled,
      listedProjectId: (id) =>
        listedProjectId(options.sessionMetadataService, id as UrlProjectId),
    }),
  );
}
