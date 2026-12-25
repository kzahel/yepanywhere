import type { SafeRestartPreservedWork } from "@yep-anywhere/shared";
import type { NotificationService } from "../notifications/index.js";
import { triggerSafeServerRestart } from "../safe-server-restart.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { EventBus } from "../watcher/index.js";
import type { ProjectQueueService } from "./ProjectQueueService.js";
import type { QueueRestartHandoff } from "./QueueRestartHandoff.js";
import { SafeRestartService } from "./SafeRestartService.js";
import { safeRestartQueueCallbacks } from "./safeRestartQueueCallbacks.js";
import type {
  PersistedSessionQueuedMessage,
  SessionQueuePersistenceService,
} from "./SessionQueuePersistenceService.js";

/** The AppOptions values a safe restart reads. */
interface SafeRestartWiringOptions {
  eventBus?: EventBus;
  notificationService?: NotificationService;
  projectQueueService?: ProjectQueueService;
  queueRestartHandoff?: QueueRestartHandoff;
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
}

interface SafeRestartWiringDeps {
  supervisor: Supervisor;
  /** Whether the operator restarts this server by hand after a change. */
  isManualReloadMode: boolean;
}

function isRecoveredPatientQueueItem(
  item: PersistedSessionQueuedMessage,
): boolean {
  return item.kind === "patient" && item.status === "paused-after-restart";
}

function getPreservedRestartWork(
  sessionQueuePersistenceService: SessionQueuePersistenceService | undefined,
): SafeRestartPreservedWork[] {
  if (!sessionQueuePersistenceService) return [];

  const recoveredPatientCount = sessionQueuePersistenceService
    .list()
    .filter(isRecoveredPatientQueueItem).length;

  return recoveredPatientCount > 0
    ? [
        {
          type: "recovered-session-queue",
          count: recoveredPatientCount,
        },
      ]
    : [];
}

/**
 * The service that restarts the server once its workers settle, keeping the
 * queued work a restart can carry over. Without an event bus, or when a change
 * reloads the server by itself, there is none.
 */
export function createSafeRestartService(
  options: SafeRestartWiringOptions,
  { supervisor, isManualReloadMode }: SafeRestartWiringDeps,
): SafeRestartService | undefined {
  return options.eventBus && isManualReloadMode
    ? new SafeRestartService({
        eventBus: options.eventBus,
        getWorkerActivity: () => supervisor.getWorkerActivity(),
        getPreservedWork: () =>
          getPreservedRestartWork(options.sessionQueuePersistenceService),
        preparePreservedWork: async () => {
          options.queueRestartHandoff?.rememberPatientQueues(
            supervisor.getAllProcesses(),
          );
          await supervisor.preserveRestartablePatientQueuesForRestart();
        },
        cancelPreservedWork: () =>
          options.queueRestartHandoff?.forgetPreservedPatients(),
        restart: (canCommit) =>
          triggerSafeServerRestart({
            canCommit,
            flush: () => options.notificationService?.flush(),
            stopBackgroundTasks: () => supervisor.stopBackgroundTasks(),
          }),
        ...safeRestartQueueCallbacks(options),
      })
    : undefined;
}
