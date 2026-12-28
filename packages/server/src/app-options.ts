import type {
  CodexCyberAccessProgram,
  CodexPlanToolMode,
  ProviderName,
} from "@yep-anywhere/shared";
import type { ArtifactConfig } from "./artifacts/config.js";
import type { AuthService } from "./auth/AuthService.js";
import type { LimitedUsersService } from "./auth/LimitedUsersService.js";
import type { UserUsageService } from "./auth/UserUsageService.js";
import type { DesktopBootstrapService } from "./desktop/DesktopBootstrapService.js";
import type { DeviceBridgeService } from "./device/DeviceBridgeService.js";
import type { FrontendProxy } from "./frontend/index.js";
import type {
  SessionDiscoveryIndexRegistry,
  SessionIndexService,
} from "./indexes/index.js";
import type {
  ProjectMetadataService,
  SessionMetadataService,
} from "./metadata/index.js";
import type { NetworkListenerControl } from "./network/listeners.js";
import type { NotificationService } from "./notifications/index.js";
import type { PeerAccessManager } from "./peer-api/manager.js";
import type { ProjectStoragePolicy } from "./projects/projectStoragePolicy.js";
import type { PushService } from "./push/index.js";
import type { NativePushService } from "./push/NativePushService.js";
import type { RecentsService } from "./recents/index.js";
import type {
  RemoteAccessService,
  RemoteSessionService,
} from "./remote-access/index.js";
import type { UploadDeps } from "./routes/upload.js";
import type { VersionRouteOptions } from "./routes/version.js";
import type { AgentProvider } from "./sdk/providers/types.js";
import type { PermissionMode } from "./sdk/types.js";
import type { SyncRelayConnection } from "./server-relay-connection.js";
import type { BrowserProfileService } from "./services/BrowserProfileService.js";
import type { BrowserSettingsBackupService } from "./services/BrowserSettingsBackupService.js";
import type { ConnectedBrowsersService } from "./services/ConnectedBrowsersService.js";
import type { DirtyFileEditorService } from "./services/DirtyFileEditorService.js";
import type { HostAwakeService } from "./services/host-awake/HostAwakeService.js";
import type { ModelInfoService } from "./services/ModelInfoService.js";
import type { NetworkBindingService } from "./services/NetworkBindingService.js";
import type { ProjectQueueService } from "./services/ProjectQueueService.js";
import type { PublicShareService } from "./services/PublicShareService.js";
import type { QueueRestartHandoff } from "./services/QueueRestartHandoff.js";
import type { RelayClientService } from "./services/RelayClientService.js";
import type { SecurityClientService } from "./services/SecurityClientService.js";
import type { ServerSettingsService } from "./services/ServerSettingsService.js";
import type { SessionQueuePersistenceService } from "./services/SessionQueuePersistenceService.js";
import type { SessionWakeLogger } from "./services/SessionWakeService.js";
import type { SharingService } from "./services/SharingService.js";
import type { SpeechBackendInstallService } from "./services/voice/speechBackendInstall.js";
import type { SpeechBackendRegistry } from "./services/voice/registry.js";
import type { ProviderCatalogFamily } from "./sessions/provider-catalog-family.js";
import type { SummaryParserWorkerMode } from "./sessions/summary-parser-worker-protocol.js";
import type { DiscoverySqliteService } from "./storage/discovery-sqlite.js";
import type { AttachmentStagingService } from "./uploads/AttachmentStagingService.js";
import type { ProviderObservationCallbacks } from "./watcher/ProviderSessionWatcherRegistry.js";
import type { EventBus } from "./watcher/index.js";

/** What the process that hosts the server hands `createApp`. */
export interface AppOptions extends ProviderObservationCallbacks {
  queueRestartHandoff?: QueueRestartHandoff;
  /** False for self-contained hosts with no external provider sessions. */
  externalSessionsEnabled?: boolean;
  /** Owned update-service lookup for embedded applications and test fixtures. */
  getLatestVersion?: VersionRouteOptions["getLatestVersion"];
  artifacts?: ArtifactConfig;
  /** Explicit provider override; null suppresses ambient provider discovery. */
  provider?: AgentProvider | null;
  projectsDir?: string; // override for testing
  codexSessionsDir?: string; // override for testing
  grokSessionsDir?: string; // override for testing
  piSessionsDir?: string; // override for testing
  antigravitySessionsDir?: string; // override for testing
  idleTimeoutMs?: number;
  /** Test-only session-detail augmentation delay for performance clock probes. */
  persistedAugmentDelayMs?: number;
  defaultPermissionMode?: PermissionMode;
  /** EventBus for file change events */
  eventBus?: EventBus;
  /** WebSocket upgrader from @hono/node-server (optional) */
  upgradeWebSocket?: UploadDeps["upgradeWebSocket"];
  /** NotificationService for tracking session read state */
  notificationService?: NotificationService;
  /** SessionMetadataService for custom titles and archive status */
  sessionMetadataService?: SessionMetadataService;
  /** Persist install-wide provider use before registering a live process. */
  onSuccessfulProviderSession?: (
    sessionId: string,
    provider: ProviderName,
  ) => Promise<void>;
  /** ProjectMetadataService for persisting added projects */
  projectMetadataService?: ProjectMetadataService;
  /** Durable project-scoped message queue service */
  projectQueueService?: ProjectQueueService;
  /** Durable store for long-lived patient queued messages */
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  /** Durable last-editor attribution for dirty Source Control files. */
  dirtyFileEditorService?: DirtyFileEditorService;
  /** SessionIndexService for caching session summaries */
  sessionIndexService?: SessionIndexService;
  /** Process-local owner registry for provider discovery shards. */
  sessionDiscoveryIndexRegistry?: SessionDiscoveryIndexRegistry;
  /** Claude summary parser child-process mode. Default off. */
  claudeSummaryParserWorkerMode?: SummaryParserWorkerMode;
  /** Codex summary parser child-process mode. Default on when unset. */
  codexSummaryParserWorkerMode?: SummaryParserWorkerMode;
  /** Project scanner cache TTL in ms (0 = rescan every request). */
  projectScanCacheTtlMs?: number;
  /** Sessions older than this many days are hidden from default scans. 0 disables. */
  sessionAutoArchiveDays?: number;
  /** Maximum concurrent workers. 0 = unlimited (default) */
  maxWorkers?: number;
  /** Idle threshold in milliseconds for preemption */
  idlePreemptThresholdMs?: number;
  /** Frontend proxy for dev mode (proxies non-API requests to Vite) */
  frontendProxy?: FrontendProxy;
  /** PushService for web push notifications */
  pushService?: PushService;
  /** RecentsService for tracking recently visited sessions */
  recentsService?: RecentsService;
  /** Maximum upload file size in bytes. 0 = unlimited */
  maxUploadSizeBytes?: number;
  /** Attachment staging service for draft attachments. */
  attachmentStagingService?: AttachmentStagingService;
  /** Maximum queue size for pending requests. 0 = unlimited */
  maxQueueSize?: number;
  /** AuthService for cookie-based auth (optional) */
  authService?: AuthService;
  /** Initialized profile-owned peer runtime; absent keeps peer access disabled. */
  peerAccess?: PeerAccessManager;
  /** Limited-user records; absent disables the second principal class. */
  limitedUsersService?: LimitedUsersService;
  userUsageService?: UserUsageService;
  /** Whether auth is disabled by env var (--auth-disable). Bypasses all auth. */
  authDisabled?: boolean;
  /** Desktop auth token for Tauri app. Requests with matching X-Desktop-Token header bypass auth. */
  desktopAuthToken?: string;
  /** Reload-safe desktop bootstrap/session service owned by the native shell. */
  desktopBootstrapService?: DesktopBootstrapService;
  /** Whether this server was launched by the signed desktop runtime. */
  desktopRuntime?: boolean;
  /** RemoteAccessService for SRP-based remote access (optional) */
  remoteAccessService?: RemoteAccessService;
  /** RemoteSessionService for session persistence (optional) */
  remoteSessionService?: RemoteSessionService;
  /** Signed continuity-key registry and security audit service. */
  securityClientService?: SecurityClientService;
  nativePushService?: NativePushService;
  /** RelayClientService for relay connection status (optional) */
  relayClientService?: RelayClientService;
  /**
   * Holder for relay config change callback.
   * The `callback` property can be set after createApp returns.
   */
  relayConfigCallbackHolder?: { callback?: SyncRelayConnection };
  /** Server host (for server-info endpoint) */
  serverHost?: string;
  /** Server port (for server-info endpoint) */
  serverPort?: number;
  /** Unique installation identifier (for server-info endpoint) */
  installId?: string;
  getCatalogFamilies?: () => readonly ProviderCatalogFamily[];
  /** Data directory for persistent state (for onboarding state) */
  dataDir?: string;
  /**
   * The server's required SQLite database. When omitted, the app opens its own
   * below `dataDir` and closes it on dispose; a passed service stays owned by
   * the caller, which shares it with session metadata.
   */
  discoverySqlite?: DiscoverySqliteService;
  /** NetworkBindingService for runtime binding configuration */
  networkBindingService?: NetworkBindingService;
  /**
   * Holder for network binding change callbacks.
   * The callbacks are set after startServer() initializes the servers.
   */
  networkBindingCallbackHolder?: { listeners?: NetworkListenerControl };
  /** ConnectedBrowsersService for tracking active browser connections */
  connectedBrowsers?: ConnectedBrowsersService;
  /** BrowserProfileService for tracking browser profile origins */
  browserProfileService?: BrowserProfileService;
  /** Explicit server-stored backup of portable browser UI settings */
  browserSettingsBackupService?: BrowserSettingsBackupService;
  /** Browser settings the superuser publishes to limited users' clients */
  limitedUserBrowserDefaultsService?: BrowserSettingsBackupService;
  /** ServerSettingsService for server-wide settings */
  serverSettingsService?: ServerSettingsService;
  /** Persistent server secret used to mint per-session wake credentials. */
  sessionWakeSecret?: Uint8Array;
  /** Session-wake diagnostics sink; injectable for warning-free tests. */
  sessionWakeLogger?: SessionWakeLogger;
  /** Reachable server base URL injected into local provider child shells. */
  getSessionWakeBaseUrl?: () => string | undefined;
  /** Agent-reachable diagnostics broker and optional private trust anchor. */
  getBrowserDebugConnection?: () =>
    | {
        baseUrl: string;
        caCertificate?: string;
      }
    | undefined;
  /** Shared location resolver and transition owner for project-scoped state. */
  projectStoragePolicy?: ProjectStoragePolicy;
  /** Process-global operating-system sleep assertion policy. */
  hostAwakeService?: HostAwakeService;
  /** ModelInfoService for cached model metadata (context windows, etc.) */
  modelInfoService?: ModelInfoService;
  /** SharingService for session sharing */
  sharingService?: SharingService;
  /** PublicShareService for secret-link read-only session shares */
  publicShareService?: PublicShareService;
  /** DeviceBridgeService for Android emulator streaming */
  deviceBridgeService?: DeviceBridgeService;
  /** If non-empty, only these provider names are exposed via the API. */
  enabledProviders?: string[];
  /** Explicit Codex CLI path supplied by an embedding runtime such as desktop. */
  codexCliPath?: string;
  /** Thread-scope Codex plan-tool override; provider default when omitted. */
  codexPlanToolMode?: CodexPlanToolMode;
  /** Cyber access program requested per Codex turn; omitted when unset. */
  codexCyberAccessProgram?: CodexCyberAccessProgram;
  /** Whether voice input is enabled. Default: true */
  voiceInputEnabled?: boolean;
  /** Validated server-routed speech backends for capability advertisement. */
  speechBackendRegistry?: SpeechBackendRegistry;
  /** Env-listed STT backends, used to union with persisted Speech settings. */
  envVoiceBackends?: string[];
  /** Installs pixi runtimes and Hugging Face weights for local STT backends. */
  speechBackendInstallService?: SpeechBackendInstallService;
  /** xAI STT key used for ya-grok and to mint direct-browser client secrets. */
  xaiSttApiKey?: string;
  /** Whether authenticated clients may borrow the long-lived xAI STT key. */
  shareXaiSttApiKeyWithClients?: boolean;
  /** Allowed directory prefixes for serving local images. Default: ["/tmp"] */
  allowedImagePaths?: string[];
}
