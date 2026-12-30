import { stat } from "node:fs/promises";
import { resolveSteerNowDefault } from "@yep-anywhere/shared";
import { taskDelivery, type TaskRewind } from "../routes/task-boundary.js";
import { SessionCommands } from "./session-commands.js";
import { nativeSessionCommandOwner } from "./native-session-commands.js";
import type { ApiReceiptStore } from "./receipt-store.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import { AutomatedLaunchGuard } from "../supervisor/automated-launch-guard.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import {
  agentApiCallerLaunch,
  effectiveGlobalInstructions,
} from "../sessions/derived-launch-sources.js";
import { getLogger } from "../logging/logger.js";
import { ApiAttachmentUploads } from "./attachment-uploads.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { WorktreeFoldPolicy } from "../projects/project-worktree-links.js";

export function createProductionApiCommands(
  publicServerId: string,
  apiReceipts: ApiReceiptStore,
  options: {
    taskRewind: TaskRewind;
    dataDir?: string;
    agentAuthRouter: AgentAuthRouter;
    serverSettingsService?: ServerSettingsService;
    sessionMetadataService?: SessionMetadataService;
    sessionQueuePersistenceService?: SessionQueuePersistenceService;
    mayFoldWorktree: WorktreeFoldPolicy;
  },
  supervisor: Supervisor,
  attachments: {
    dataDir: string;
    policy: ProjectStoragePolicy;
    maxUploadSizeBytes?: number;
  },
) {
  return new SessionCommands(
    publicServerId,
    apiReceipts,
    nativeSessionCommandOwner({
      taskDelivery: taskDelivery(
        supervisor,
        options.sessionMetadataService,
        options.taskRewind,
      ),
      supervisor,
      agentAuthRouter: options.agentAuthRouter,
      attachmentStoragePolicy: attachments.policy,
      sessionQueuePersistenceService: options.sessionQueuePersistenceService,
      sessionMetadataService: options.sessionMetadataService,
      dataDir: options.dataDir,
      approvalAuditEnabled: () =>
        options.serverSettingsService?.getSetting("approvalAuditLogEnabled") ===
        true,
      creations: options.sessionMetadataService?.creations,
      callerLaunch: agentApiCallerLaunch(options, supervisor),
      projectDirectoryExists: (path) =>
        stat(path).then(
          (entry) => entry.isDirectory(),
          () => false,
        ),
      mayFoldWorktree: options.mayFoldWorktree,
      recordWorktree: async (worktreePath, ownerPath) =>
        options.sessionMetadataService?.worktreeLinks.record(
          worktreePath,
          ownerPath,
          options.mayFoldWorktree,
        ),
      globalInstructions: () =>
        effectiveGlobalInstructions(options.serverSettingsService),
      steerNowDefault: (provider) =>
        resolveSteerNowDefault(
          options.serverSettingsService?.getSetting("clientDefaults"),
          provider,
        ),
    }),
    () =>
      options.serverSettingsService?.getSetting("agentApiManagementEnabled") ===
      true,
    (error) =>
      getLogger().error(
        { error },
        "Agent API command outcome persistence failed",
      ),
    // The receipt says only that the outcome is uncertain; say why here.
    (receiptId, reason) =>
      getLogger().warn(
        {
          event: "agent_api_launch_failed",
          receiptId,
          reason:
            reason instanceof Error
              ? (reason.stack ?? reason.message)
              : reason === undefined
                ? "no reason reported"
                : String(reason),
        },
        "Agent API session launch ended without a durable outcome",
      ),
    new ApiAttachmentUploads(
      attachments.dataDir,
      attachments.maxUploadSizeBytes,
    ),
    new AutomatedLaunchGuard(),
  );
}
