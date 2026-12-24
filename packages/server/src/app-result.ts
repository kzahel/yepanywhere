import type { HttpBindings } from "@hono/node-server";
import type { Hono } from "hono";
import type { ArtifactServer } from "./artifacts/ArtifactServer.js";
import type { ConversationSubscriptions } from "./conversation/conversation-subscriptions.js";
import type { createMediaThumbnailService } from "./media/MediaThumbnailService.js";
import type { GlossaryIndexService } from "./projects/glossaryIndexService.js";
import type { ProjectScanner } from "./projects/scanner.js";
import type { SubscriptionAccessTarget } from "./routes/ws-access-target.js";
import type { SrpLimitedUserLookup } from "./routes/ws-srp-handlers.js";
import type { RetainedSessionCollections } from "./services/RetainedSessionCollections.js";
import type { SafeRestartService } from "./services/SafeRestartService.js";
import type { createClaudeTranscriptCache } from "./sessions/claude-transcript-cache.js";
import type { ISessionReader } from "./sessions/types.js";
import type { ExternalSessionTracker } from "./supervisor/ExternalSessionTracker.js";
import type { Supervisor } from "./supervisor/Supervisor.js";
import type { Project } from "./supervisor/types.js";
import type { BusEvent, FocusedSessionWatchManager } from "./watcher/index.js";
import type { NativeSessionRef } from "@yep-anywhere/shared";

/** What `createApp` hands the process that hosts it. */
export interface AppResult {
  safeRestartService?: SafeRestartService;
  focusedSessionWatchManager: FocusedSessionWatchManager;
  /** The owner behind v0 conversation reads, for observing its demand in tests. */
  conversationSubscriptions: ConversationSubscriptions;
  artifactServer: ArtifactServer;
  mediaThumbnails: ReturnType<typeof createMediaThumbnailService>;
  app: Hono<{ Bindings: HttpBindings }>;
  /** Supervisor instance for debug API access */
  supervisor: Supervisor;
  /** Project scanner for debug API access */
  scanner: ProjectScanner;
  claudeTranscripts: ReturnType<typeof createClaudeTranscriptCache>;
  /** The retained catalog, for maintenance diagnostics. */
  sessionCatalog: Pick<RetainedSessionCollections, "getDiagnostics">;
  readerFactory: (
    project: Project,
    native?: NativeSessionRef,
  ) => ISessionReader;
  /** Close cached session readers and their owned parser workers. */
  disposeSessionReaders: () => Promise<void>;
  /** Stop push generation and supervisor automation before provider shutdown. */
  stopNotifications: () => void;
  /** Shared resolver used by the artifact route and glossary subscriptions. */
  glossaryIndexService: GlossaryIndexService;
  /** Global external-session observer and its bounded background diagnostics. */
  externalTracker?: ExternalSessionTracker;
  /** Authenticated exact probes for bare absolute-path viewer links. */
  resolveAbsoluteFilePaths: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
  /** Limited-user SRP verifier lookup for the relay handshake. */
  limitedUsers?: SrpLimitedUserLookup;
  /**
   * Whether an authenticated websocket identity may open a subscription or
   * start a session upload.
   * See topics/limited-users.md § Delivery v1 — Authorization.
   */
  authorizeSubscription: (params: {
    username: string | null;
    target: SubscriptionAccessTarget;
  }) => Promise<boolean>;
  /** One activity event as an authenticated identity may receive it. */
  activityEventForIdentity: (
    username: string | null,
    event: BusEvent,
  ) => BusEvent | null;
}
