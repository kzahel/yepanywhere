import { filedProjectId } from "../metadata/session-working-project.js";
import type { RemoteAccessService } from "../remote-access/RemoteAccessService.js";
import type {
  ConversationSubscriptions,
  OpenConversationSource,
} from "../conversation/conversation-subscriptions.js";
import type { SessionMetadataService } from "../metadata/index.js";
import { localPeerHost } from "../peer-api/connection-contracts.js";
import type { PeerAccessManager } from "../peer-api/manager.js";
import type { ProjectAppStore } from "../projects/ProjectAppStore.js";
import type { ProjectStoragePolicy } from "../projects/projectStoragePolicy.js";
import type { WorktreeFoldPolicy } from "../projects/project-worktree-links.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { TaskRewind } from "../routes/task-boundary.js";
import type { RetainedItemsDeps } from "../routes/global-sessions-deps.js";
import { startScheduleRuntime } from "../schedules/runtime.js";
import type { AgentProvider } from "../sdk/providers/types.js";
import type { AgentAuthRouter } from "../services/AgentAuthRouter.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { SessionWakeWaits } from "../services/SessionWakeService.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import { retainedSessionQuery } from "../services/retained-session-query.js";
import type { SessionRelationshipWriter } from "../sessions/SessionRelationshipWriter.js";
import { readLoggedAskTitle } from "../sessions/logged-ask-title.js";
import type { SessionRelationshipRead } from "../sessions/session-relationship-read.js";
import type { DiscoverySqliteService } from "../storage/discovery-sqlite.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { EventBus } from "../watcher/index.js";
import {
  createConversationFollow,
  createConversationRead,
} from "./conversation.js";
import { deliveredTurnSenderIds } from "../sessions/delivered-turn-senders.js";
import { createConversationWindowRead } from "./conversation-window.js";
import { ownedApiSessions } from "./owned-sessions.js";
import { createProductionApiCommands } from "./production-commands.js";
import {
  configuredApiProviders,
  productionApiSources,
} from "./production-sources.js";
import { ApiReceiptStore } from "./receipt-store.js";
import { CoreApi, type CoreApiSources } from "./service.js";
import { startSessionWaits } from "./session-wait-runtime.js";

/** The AppOptions values this server's agent API reads. */
interface LocalAgentApiOptions {
  eventBus?: EventBus;
  sessionMetadataService?: SessionMetadataService;
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  serverSettingsService?: ServerSettingsService;
  peerAccess?: PeerAccessManager;
  remoteAccessService?: RemoteAccessService;
  dataDir?: string;
  maxUploadSizeBytes?: number;
  provider?: AgentProvider | null;
  enabledProviders?: string[];
}

interface LocalAgentApiDeps {
  taskRewind: TaskRewind;
  discoverySqlite: DiscoverySqliteService;
  publicServerId: string;
  sessionRelationships: SessionRelationshipWriter;
  relationshipRead: SessionRelationshipRead | undefined;
  agentAuthRouter: AgentAuthRouter;
  supervisor: Supervisor;
  scanner: ProjectScanner;
  mayFoldWorktree: WorktreeFoldPolicy;
  retainedCollections: RetainedSessionCollections;
  retainedQueryDeps: RetainedItemsDeps;
  conversationSubscriptions: ConversationSubscriptions;
  openConversation: OpenConversationSource;
  projectAppStore: ProjectAppStore;
  projectStoragePolicy: ProjectStoragePolicy;
  effectiveDataDir: string;
  sessionReadLifetime: AbortController;
  /** What other services of this server add to the read sources. */
  extraSources: Partial<CoreApiSources>;
}

/**
 * This server's own agent API: command receipts, the command owner, the read
 * sources, the schedules that call them and the controller that serves them,
 * which peer access wraps when it is configured. The caller closes the
 * receipts and commands.
 */
export function createLocalAgentApi(
  options: LocalAgentApiOptions,
  {
    discoverySqlite,
    taskRewind,
    publicServerId,
    sessionRelationships,
    relationshipRead,
    agentAuthRouter,
    supervisor,
    scanner,
    mayFoldWorktree,
    retainedCollections,
    retainedQueryDeps,
    conversationSubscriptions,
    openConversation,
    projectAppStore,
    projectStoragePolicy,
    effectiveDataDir,
    sessionReadLifetime,
    extraSources,
  }: LocalAgentApiDeps,
) {
  const apiReceipts = new ApiReceiptStore(
    discoverySqlite.getDatabase(),
    sessionRelationships,
  );
  const apiCommands = createProductionApiCommands(
    publicServerId,
    apiReceipts,
    { ...options, agentAuthRouter, taskRewind, mayFoldWorktree },
    supervisor,
    {
      dataDir: effectiveDataDir,
      policy: projectStoragePolicy,
      maxUploadSizeBytes: options.maxUploadSizeBytes,
    },
  );
  const coreSources: CoreApiSources = {
    relationships: relationshipRead,
    peerAuthentication: () => !!options.peerAccess,
    serverMetadata: () =>
      localPeerHost(
        publicServerId,
        options.serverSettingsService?.getSetting("hostIdentity")?.icon,
      ),
    // Peers link here through the relay, so a Direct-only server has none, nor
    // does one whose account has no password to log in with.
    relayUsername: () =>
      options.remoteAccessService?.isConfigured()
        ? options.remoteAccessService.getRelayConfig()?.username
        : undefined,
    activeSessions: (projects) =>
      supervisor
        .getAllProcesses()
        .filter(
          (process) =>
            !process.isTerminated &&
            (!projects ||
              projects.includes(
                filedProjectId(
                  options.sessionMetadataService,
                  options.sessionMetadataService?.getMetadata(
                    process.sessionId,
                  ),
                  process.projectId,
                ),
              )),
        ).length,
    commands: apiCommands,
    mayFoldWorktree,
    ...extraSources,
    ...productionApiSources({
      supervisor,
      eventBus: options.eventBus,
      agentAuthRouter,
      scanner,
      sessions: retainedCollections,
      collection: () =>
        retainedSessionQuery(retainedCollections, retainedQueryDeps),
      metadata: options.sessionMetadataService,
      providers: () => configuredApiProviders(options),
      ownedSessions: () =>
        ownedApiSessions(supervisor, options.sessionMetadataService),
      hiddenProjects: (username) => projectAppStore.hiddenProjectIds(username),
    }),
    conversation: createConversationRead(conversationSubscriptions),
    conversationWindow: createConversationWindowRead(
      openConversation,
      (sessionId) =>
        options.sessionMetadataService
          ? deliveredTurnSenderIds(sessionId, options.sessionMetadataService)
          : new Map(),
      readLoggedAskTitle,
    ),
    followConversation: createConversationFollow(
      conversationSubscriptions,
      publicServerId,
    ),
  };
  const localCore = new CoreApi(publicServerId, coreSources);
  startSessionWaits({
    database: discoverySqlite.getDatabase(),
    sources: coreSources,
    eventBus: options.eventBus,
    lifetime: sessionReadLifetime.signal,
    supervisor,
  });
  const scheduleRuntime = startScheduleRuntime({
    database: discoverySqlite.getDatabase(),
    core: localCore,
    sources: coreSources,
    supervisor,
    settings: options.serverSettingsService,
    lifetime: sessionReadLifetime.signal,
  });
  const agentApiController = options.peerAccess
    ? options.peerAccess.bind(
        localCore,
        discoverySqlite.getDatabase(),
        apiReceipts,
        coreSources.projects,
      )
    : localCore;
  return {
    apiReceipts,
    apiCommands,
    scheduleRuntime,
    localCore,
    coreSources,
    agentApiController,
    /** The wake token proved the session, so no v0 launch lease is needed. */
    settleWakeWaits: (
      sessionId: string,
      { waitIds, status, outcome }: SessionWakeWaits,
    ) =>
      coreSources.sessionWaits?.resolveByWake(
        apiReceipts.resolveId(sessionId),
        waitIds,
        status,
        outcome,
      ),
  };
}
