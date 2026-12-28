import * as path from "node:path";
import { AuthService } from "./auth/AuthService.js";
import { UserUsageService } from "./auth/UserUsageService.js";
import { LimitedUsersService } from "./auth/LimitedUsersService.js";
import type { Config } from "./config.js";
import {
  SessionDiscoveryIndexRegistry,
  SessionIndexService,
} from "./indexes/index.js";
import {
  ProjectMetadataService,
  SessionMetadataService,
} from "./metadata/index.js";
import { NotificationService } from "./notifications/index.js";
import { ProjectStoragePolicy } from "./projects/projectStoragePolicy.js";
import { PushService } from "./push/index.js";
import { NativePushService } from "./push/NativePushService.js";
import { RecentsService } from "./recents/index.js";
import {
  RemoteAccessService,
  RemoteSessionService,
} from "./remote-access/index.js";
import { holdQueueRecoveryAdmission } from "./server-restart-control.js";
import {
  BrowserProfileService,
  BrowserSettingsBackupService,
  ConnectedBrowsersService,
  DirtyFileEditorService,
  HostAwakeService,
  InstallService,
  ModelInfoService,
  NetworkBindingService,
  ProjectQueueService,
  PublicShareService,
  RelayClientService,
  SecurityClientService,
  ServerSettingsService,
  SessionQueuePersistenceService,
  SharingService,
} from "./services/index.js";
import { QueueRestartHandoff } from "./services/QueueRestartHandoff.js";
import {
  DiscoverySqliteService,
  DiscoveryStorageError,
} from "./storage/discovery-sqlite.js";
import { AttachmentStagingService } from "./uploads/AttachmentStagingService.js";
import type { EventBus } from "./watcher/index.js";
import { listedProjectId } from "./metadata/session-working-project.js";

/**
 * Construct the services one server process owns. Construction order is
 * deliberate; loading their persisted state is the caller's startup sequence.
 */
export async function createServerServices(config: Config, eventBus: EventBus) {
  // The SQLite database is required: session metadata lives there, so a server
  // that cannot open it does not start (topics/required-sqlite.md).
  const discoverySqlite = (() => {
    try {
      return new DiscoverySqliteService({ dataDir: config.dataDir });
    } catch (error) {
      if (!(error instanceof DiscoveryStorageError)) throw error;
      console.error(`[Startup] ${error.message}`);
      process.exit(1);
    }
  })();

  const notificationService = new NotificationService({
    database: discoverySqlite.getDatabase(),
    eventBus,
    dataDir: config.dataDir,
  });
  const sessionMetadataService = new SessionMetadataService({
    dataDir: config.dataDir,
    database: discoverySqlite.getDatabase(),
  });
  const projectMetadataService = new ProjectMetadataService({
    dataDir: config.dataDir,
  });
  const projectQueueService = new ProjectQueueService({
    dataDir: config.dataDir,
    eventBus,
  });
  const sessionQueuePersistenceService = new SessionQueuePersistenceService({
    dataDir: config.dataDir,
    eventBus,
  });
  const queueRestartHandoff = new QueueRestartHandoff(
    config.dataDir,
    projectQueueService,
    sessionQueuePersistenceService,
  );
  const queueRestartRecord = await queueRestartHandoff.consume();
  holdQueueRecoveryAdmission(queueRestartRecord !== undefined);
  const sessionDiscoveryIndexRegistry = new SessionDiscoveryIndexRegistry();
  const sessionIndexService = new SessionIndexService({
    database: discoverySqlite.getDatabase(),
    projectsDir: config.claudeProjectsDir,
    dataDir: path.join(config.dataDir, "indexes"),
    fullValidationIntervalMs: config.sessionIndexFullValidationMs,
    summaryParseConcurrency: config.sessionIndexSummaryParseConcurrency,
    sessionDiscoveryIndexRegistry,
    listedProjectId: (id) => listedProjectId(sessionMetadataService, id),
    eventBus,
  });
  const pushService = new PushService({ dataDir: config.dataDir });
  const browserProfileService = new BrowserProfileService({
    dataDir: config.dataDir,
    getProtectedBrowserProfileIds: () =>
      Object.keys(pushService.getSubscriptions()),
  });
  const recentsService = new RecentsService({
    dataDir: config.dataDir,
    onChanged: () =>
      eventBus.emit({
        type: "recents-changed",
        timestamp: new Date().toISOString(),
      }),
  });
  const authService = new AuthService({
    dataDir: config.dataDir,
    sessionTtlMs: config.authSessionTtlMs,
    cookieSecret: config.authCookieSecret,
  });
  const limitedUsersService = new LimitedUsersService({
    dataDir: config.dataDir,
  });
  const userUsageService = new UserUsageService({ dataDir: config.dataDir });
  const remoteAccessService = new RemoteAccessService({
    dataDir: config.dataDir,
  });
  const remoteSessionService = new RemoteSessionService({
    dataDir: config.dataDir,
  });
  const installService = new InstallService({
    dataDir: config.dataDir,
    discoverExternalSessions: config.externalSessionsEnabled !== false,
  });
  const relayClientService = new RelayClientService();
  const relaySpeechClientService = new RelayClientService();
  const networkBindingService = new NetworkBindingService({
    dataDir: config.dataDir,
    cliPortOverride: config.cliPortOverride ? config.port : undefined,
    cliHostOverride: config.cliHostOverride ? config.host : undefined,
    defaultPort: 3400,
  });
  const connectedBrowsersService = new ConnectedBrowsersService(eventBus);
  const securityClientService = new SecurityClientService({
    dataDir: config.dataDir,
    remoteSessionService,
    browserProfileService,
    connectedBrowsers: connectedBrowsersService,
    pushService,
  });
  const nativePushService = new NativePushService(securityClientService);
  pushService.setNativePushService(nativePushService);
  const serverSettingsService = new ServerSettingsService({
    dataDir: config.dataDir,
  });
  const projectStoragePolicy = new ProjectStoragePolicy({
    dataDir: config.dataDir,
    getMode: () =>
      serverSettingsService.getSetting("projectDirectoryStorage") ?? "app-data",
  });
  const hostAwakeService = new HostAwakeService();
  const browserSettingsBackupService = new BrowserSettingsBackupService({
    dataDir: config.dataDir,
  });
  const limitedUserBrowserDefaultsService = new BrowserSettingsBackupService({
    dataDir: config.dataDir,
    fileName: "limited-user-browser-defaults.json",
  });
  const sharingService = new SharingService({
    dataDir: config.dataDir,
  });
  const publicShareService = new PublicShareService({
    dataDir: config.dataDir,
  });
  const modelInfoService = new ModelInfoService({ dataDir: config.dataDir });
  const attachmentStagingService = new AttachmentStagingService({
    dataDir: config.dataDir,
    maxUploadSizeBytes: config.maxUploadSizeBytes,
    storagePolicy: projectStoragePolicy,
  });
  const dirtyFileEditorService = new DirtyFileEditorService({
    dataDir: config.dataDir,
  });

  return {
    discoverySqlite,
    notificationService,
    sessionMetadataService,
    projectMetadataService,
    projectQueueService,
    sessionQueuePersistenceService,
    queueRestartHandoff,
    queueRestartRecord,
    sessionDiscoveryIndexRegistry,
    sessionIndexService,
    pushService,
    browserProfileService,
    recentsService,
    authService,
    limitedUsersService,
    userUsageService,
    remoteAccessService,
    remoteSessionService,
    installService,
    relayClientService,
    relaySpeechClientService,
    networkBindingService,
    connectedBrowsersService,
    securityClientService,
    nativePushService,
    serverSettingsService,
    projectStoragePolicy,
    hostAwakeService,
    browserSettingsBackupService,
    limitedUserBrowserDefaultsService,
    sharingService,
    publicShareService,
    modelInfoService,
    attachmentStagingService,
    dirtyFileEditorService,
  };
}
