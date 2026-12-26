import {
  DEFAULT_PROJECT_QUEUE_QUIET_SECONDS,
  type LimitedUserGrants,
  clampProjectQueueQuietSeconds,
} from "@yep-anywhere/shared";
import type { SessionAccessResolver } from "../auth/sessionAccess.js";
import type { SessionMetadataService } from "../metadata/index.js";
import { effectiveGlobalInstructions } from "../sessions/derived-launch-sources.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import {
  sessionLaunchPlace,
  sessionWorkProjectId,
} from "../supervisor/session-launch-folder.js";
import type { AttachmentStagingService } from "../uploads/AttachmentStagingService.js";
import type { EventBus } from "../watcher/index.js";
import { ProjectQueueScheduler } from "./ProjectQueueScheduler.js";
import type { ProjectQueueService } from "./ProjectQueueService.js";
import type { QueueRestartHandoff } from "./QueueRestartHandoff.js";
import type { ServerSettingsService } from "./ServerSettingsService.js";
import type { SessionQueuePersistenceService } from "./SessionQueuePersistenceService.js";
import {
  filedProjectId,
  listedProjectId,
} from "../metadata/session-working-project.js";

/** The AppOptions values Project Queue scheduling reads. */
interface ProjectQueueSchedulingOptions {
  queueRestartHandoff?: QueueRestartHandoff;
  eventBus?: EventBus;
  sessionMetadataService?: SessionMetadataService;
  projectQueueService?: ProjectQueueService;
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  serverSettingsService?: ServerSettingsService;
}

interface ProjectQueueSchedulingDeps {
  supervisor: Supervisor;
  attachmentStagingService: AttachmentStagingService;
  externalTracker: ExternalSessionTracker | undefined;
  getActiveLimitedGrants: (username: string) => LimitedUserGrants | null;
  sessionAccessResolver: SessionAccessResolver;
}

/**
 * Attaches the creation store to the Project Queue and starts its scheduler.
 * Without an event bus or a queue there is no scheduler.
 */
export function createProjectQueueScheduler(
  options: ProjectQueueSchedulingOptions,
  {
    supervisor,
    attachmentStagingService,
    externalTracker,
    getActiveLimitedGrants,
    sessionAccessResolver,
  }: ProjectQueueSchedulingDeps,
): ProjectQueueScheduler | undefined {
  options.projectQueueService?.attachCreationStore(
    options.sessionMetadataService?.creations,
  );
  let projectQueueScheduler: ProjectQueueScheduler | undefined;
  if (options.eventBus && options.projectQueueService) {
    projectQueueScheduler = new ProjectQueueScheduler({
      eventBus: options.eventBus,
      projectQueueService: options.projectQueueService,
      creations: options.sessionMetadataService?.creations,
      supervisor,
      attachmentStagingService,
      sessionQueuePersistenceService: options.sessionQueuePersistenceService,
      externalTracker,
      getIdleGraceMs: () =>
        (clampProjectQueueQuietSeconds(
          options.serverSettingsService?.getSetting("projectQueueQuietSeconds"),
        ) ?? DEFAULT_PROJECT_QUEUE_QUIET_SECONDS) * 1000,
      getReadinessCommand: () =>
        options.serverSettingsService?.getSetting(
          "projectQueueReadinessCheck",
        ) ?? null,
      getEffectiveProcessProjectId: (process) =>
        filedProjectId(
          options.sessionMetadataService,
          options.sessionMetadataService?.getMetadata(process.sessionId),
          process.projectId,
        ),
      listedProjectId: (projectId) =>
        listedProjectId(options.sessionMetadataService, projectId),
      getGlobalInstructions: () =>
        effectiveGlobalInstructions(options.serverSettingsService),
      isSessionAutomationPaused: (sessionId) =>
        options.sessionMetadataService?.getMetadata(sessionId)
          ?.automationPausedUntilUserTurn === true,
      getSessionLaunchMetadata: (sessionId) => {
        const metadata = options.sessionMetadataService?.getMetadata(sessionId);
        if (!metadata) return undefined;
        return {
          permissions: options.queueRestartHandoff?.permissionRulesForSession(
            sessionId,
            supervisor.getProcessForSession(sessionId),
          ),
          sandboxLevel: metadata.sandboxLevel,
          sandboxNetworkFirewall: metadata.sandboxNetworkFirewall,
          sandboxStateKey: metadata.sandboxStateKey,
          sandboxProjectPath: metadata.sandboxProjectPath,
          workingProjectId:
            metadata.workingProjectId &&
            listedProjectId(
              options.sessionMetadataService,
              metadata.workingProjectId,
            ),
          createdByUser: metadata.createdByUser,
          provider: options.sessionMetadataService?.getProvider(sessionId),
        };
      },
      getSessionWorkProjectId: (sessionId, projectId) =>
        sessionWorkProjectId(
          options.sessionMetadataService,
          sessionId,
          projectId,
        ),
      getSessionLaunchFolder: (sessionId, projectPath) =>
        sessionLaunchPlace(
          options.sessionMetadataService,
          sessionId,
          projectPath,
        ).folder,
      getLimitedUserGrants: getActiveLimitedGrants,
      isSessionFreshForLimitedTurn: async (sessionId, grants) => {
        const facts = await sessionAccessResolver.resolve(sessionId);
        return (
          facts !== null &&
          sessionAccessResolver.isFresh(facts, {
            offsetMinutes: grants.joinStaleOffsetMinutes,
          })
        );
      },
    });
  }
  return projectQueueScheduler;
}
