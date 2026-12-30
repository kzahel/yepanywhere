import type { HttpBindings } from "@hono/node-server";
import type { LimitedUserGrants } from "@yep-anywhere/shared";
import type { Hono } from "hono";
import type { UserUsageService } from "../auth/UserUsageService.js";
import { CoreApiError } from "../core-api/service.js";
import type { SessionIndexService } from "../indexes/index.js";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type {
  ProjectMetadataService,
  SessionMetadataService,
} from "../metadata/index.js";
import type { NotificationService } from "../notifications/index.js";
import type { CodexSessionScanner } from "../projects/codex-scanner.js";
import type { ProjectScanner } from "../projects/scanner.js";
import { agentSelfEnabled } from "../sdk/providers/agent-self.js";
import type { BangCommandService } from "../services/BangCommandService.js";
import type { ClearloopService } from "../services/ClearloopService.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import type { ProjectQueueScheduler } from "../services/ProjectQueueScheduler.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import type { NestedHarnessRelationshipService } from "../sessions/NestedHarnessRelationshipService.js";
import type { ProviderChildRelationshipService } from "../sessions/ProviderChildRelationshipService.js";
import type { createSessionReaders } from "../sessions/session-readers.js";
import type { SessionRelationshipRead } from "../sessions/session-relationship-read.js";
import type { createSessionSummaryReads } from "../sessions/session-summary-reads.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { EventBus } from "../watcher/index.js";
import { createBangCommandsRoutes } from "./bang-commands.js";
import { createContextBreakdownRoutes } from "./context-breakdown.js";
import type { createLocalResourcePathPolicy } from "./local-resource-policy.js";
import { createSessionArchiveRoutes } from "./session-archive.js";
import { createSessionDoneRoutes } from "./session-done.js";
import { createSessionRelationshipRoutes } from "./session-relationships.js";
import { createSessionTerminateRoutes } from "./session-terminate.js";
import { createSessionViewRoutes } from "./session-view.js";
import { createSessionsRoutes } from "./sessions.js";
import type { SessionsDeps } from "./sessions-deps.js";
import { createSupervisorQueueRoutes } from "./supervisor-queue.js";
import { listedProjectId } from "../metadata/session-working-project.js";
import type { UrlProjectId } from "@yep-anywhere/shared";

type SessionReaders = ReturnType<typeof createSessionReaders>;

/** The AppOptions values the session routes read. */
interface SessionControlMountOptions {
  persistedAugmentDelayMs?: number;
  eventBus?: EventBus;
  notificationService?: NotificationService;
  sessionMetadataService?: SessionMetadataService;
  projectMetadataService?: ProjectMetadataService;
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  sessionIndexService?: SessionIndexService;
  userUsageService?: UserUsageService;
  dataDir?: string;
  serverSettingsService?: ServerSettingsService;
  modelInfoService?: ModelInfoService;
}

/** createApp locals the session routes read. */
interface SessionControlMountDeps
  extends Pick<
    SessionReaders,
    | "readerFactory"
    | "codexReaderFactory"
    | "grokReaderFactory"
    | "piReaderFactory"
  > {
  scanner: ProjectScanner;
  supervisor: Supervisor;
  projectBosses: SessionsDeps["projectBosses"];
  sessionReadLifetime: AbortController;
  bangCommandService: BangCommandService | null;
  getSessionListSummary: ReturnType<
    typeof createSessionSummaryReads
  >["getSessionListSummary"];
  relationshipRead: SessionRelationshipRead | undefined;
  providerChildRelationships: ProviderChildRelationshipService;
  harnessRelationships: NestedHarnessRelationshipService;
  getActiveLimitedGrants: (username: string) => LimitedUserGrants | null;
  /** Called per read: issue associations are mounted after these routes. */
  observeIssueWindow: SessionsDeps["onIssueWindow"];
  externalTracker: ExternalSessionTracker | undefined;
  projectQueueScheduler: ProjectQueueScheduler | undefined;
  codexScanner: CodexSessionScanner;
  codexSessionsDir: string;
  grokSessionsDir: string;
  piSessionsDir: string;
  toolResultMediaStore: ToolResultMediaStore;
  clearloopService: ClearloopService | undefined;
  localResourcePathPolicy: ReturnType<typeof createLocalResourcePathPolicy>;
}

/**
 * Mounts the routes that read and drive one session: the supervisor queue,
 * bang commands, relationships, session detail and input, and the done,
 * archive, terminate, context-breakdown and view actions. They share the
 * `/api` and `/api/sessions` prefixes, so their relative order is kept.
 */
export function mountSessionControlRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: SessionControlMountOptions,
  {
    scanner,
    supervisor,
    projectBosses,
    sessionReadLifetime,
    bangCommandService,
    getSessionListSummary,
    relationshipRead,
    providerChildRelationships,
    harnessRelationships,
    getActiveLimitedGrants,
    observeIssueWindow,
    readerFactory,
    codexReaderFactory,
    grokReaderFactory,
    piReaderFactory,
    externalTracker,
    projectQueueScheduler,
    codexScanner,
    codexSessionsDir,
    grokSessionsDir,
    piSessionsDir,
    toolResultMediaStore,
    clearloopService,
    localResourcePathPolicy,
  }: SessionControlMountDeps,
): void {
  app.route("/api", createSupervisorQueueRoutes(supervisor));
  if (options.sessionMetadataService && bangCommandService) {
    app.route(
      "/api",
      createBangCommandsRoutes({
        scanner,
        sessionMetadataService: options.sessionMetadataService,
        bangCommandService,
        bangHistoryViewEnabled: () =>
          options.serverSettingsService?.getSetting("clientDefaults")
            ?.bangCommandsEnabled === true,
        sessionBelongsToProject: async (project, sessionId) => {
          const saved = options.sessionMetadataService;
          const listed = (id: UrlProjectId | undefined) =>
            id !== undefined &&
            listedProjectId(saved, id) === listedProjectId(saved, project.id);
          const metadataProjectId =
            saved?.getMetadata(sessionId)?.workingProjectId;
          if (metadataProjectId) return listed(metadataProjectId);
          const process = supervisor.getProcessForSession(sessionId);
          if (process) return listed(process.projectId);
          const summary = await getSessionListSummary(sessionId, project.id);
          return listed(summary?.projectId);
        },
      }),
    );
  }
  app.route(
    "/api",
    createSessionRelationshipRoutes(
      relationshipRead ??
        (async () => {
          throw new CoreApiError(
            "relationships_unavailable",
            "Relationships are unavailable",
            503,
          );
        }),
    ),
  );
  app.route(
    "/api",
    createSessionsRoutes({
      projectBosses,
      providerChildRelationships,
      harnessRelationships,
      getLimitedUserGrants: getActiveLimitedGrants,
      signal: sessionReadLifetime.signal,
      onIssueWindow: observeIssueWindow,
      supervisor,
      scanner,
      readerFactory,
      externalTracker,
      notificationService: options.notificationService,
      sessionIndexService: options.sessionIndexService,
      sessionMetadataService: options.sessionMetadataService,
      userUsageService: options.userUsageService,
      projectMetadataService: options.projectMetadataService,
      projectQueueScheduler,
      eventBus: options.eventBus,
      codexScanner,
      codexSessionsDir,
      codexReaderFactory,
      grokSessionsDir,
      grokReaderFactory,
      piSessionsDir,
      piReaderFactory,
      serverSettingsService: options.serverSettingsService,
      modelInfoService: options.modelInfoService,
      sessionQueuePersistenceService: options.sessionQueuePersistenceService,
      toolResultMediaStore,
      dataDir: options.dataDir,
      persistedAugmentDelayMs: options.persistedAugmentDelayMs,
      clearloopService,
      resolveAbsoluteFilePaths: localResourcePathPolicy.findAllowedFilePaths,
    }),
  );
  app.route(
    "/api/sessions",
    createSessionDoneRoutes({
      supervisor,
      sessionMetadataService: options.sessionMetadataService,
      sessionQueuePersistenceService: options.sessionQueuePersistenceService,
    }),
  );
  app.route(
    "/api/sessions",
    createSessionArchiveRoutes({
      supervisor,
      sessionMetadataService: options.sessionMetadataService,
      sessionQueuePersistenceService: options.sessionQueuePersistenceService,
      eventBus: options.eventBus,
    }),
  );
  app.route(
    "/api/sessions",
    createSessionTerminateRoutes({
      supervisor,
      sessionMetadataService: options.sessionMetadataService,
      sessionQueuePersistenceService: options.sessionQueuePersistenceService,
      eventBus: options.eventBus,
    }),
  );
  app.route("/api/sessions", createContextBreakdownRoutes({ supervisor }));
  if (agentSelfEnabled())
    app.route(
      "/api/sessions",
      createSessionViewRoutes({ sessionViews: supervisor.sessionViews }),
    );
}
