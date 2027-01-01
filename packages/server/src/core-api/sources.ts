import type { ConversationFiles } from "../conversation/conversation-files.js";
import type { WorktreeFoldPolicy } from "../projects/project-worktree-links.js";
import type { SessionApiPageQuery } from "../services/session-api-collection.js";
import type { SessionRelationshipRead } from "../sessions/session-relationship-read.js";
import type { ApiBackingStore } from "./backing-store.js";
import type {
  ApiProject,
  ApiProvider,
  ApiServerMetadata,
  ApiSession,
  ApiSessionDetail,
  CatalogState,
} from "./contracts.js";
import type {
  ApiConversation,
  ApiConversationFollow,
  ConversationFollowQuery,
  ConversationReadQuery,
} from "./conversation.js";
import type { ConversationWindowRead } from "./conversation-window.js";
import type { InboxReader } from "./inbox-contracts.js";
import type { LaunchDefaults } from "./launch-resolution.js";
import type { ApiProviderUsage } from "./provider-usage-contracts.js";
import type { ScheduleApi } from "./schedule-handlers.js";
import type {
  ApiSelection,
  ApiSessionInspection,
  SelectionQuery,
} from "./selection-contracts.js";
import type { SessionCommands } from "./session-commands.js";
import type { SessionMetadataPatch } from "./session-metadata-contracts.js";
import type { SessionSearchSource } from "./session-search.js";
import type { SessionWaitApi } from "./session-wait-handlers.js";

/** What a server supplies to the v0 dispatcher; absent members are unavailable. */
export interface CoreApiSources {
  backingStore?(
    session: ApiSession,
    signal?: AbortSignal,
  ): Promise<ApiBackingStore>;
  selection?(
    query: SelectionQuery,
    signal?: AbortSignal,
  ): Promise<ApiSelection>;
  providerUsage?(
    provider: ApiProviderUsage["items"][number]["provider"] | undefined,
  ): Promise<ApiProviderUsage>;
  sessionInspection?(sessionId: string): ApiSessionInspection;
  relationships?: SessionRelationshipRead;
  peerAuthentication?: () => boolean;
  /** Cheap local display facts; does not discover providers or probe peers. */
  serverMetadata?(): ApiServerMetadata;
  relayUsername?(): string | undefined;
  activeSessions?(projects?: readonly string[]): number;
  inbox?: InboxReader;
  commands?: SessionCommands;
  /** Attached by the profile's schedule runtime once it owns the store. */
  schedules?: ScheduleApi;
  /** Absent once the profile closes its store. */
  sessionWaits?: SessionWaitApi;
  managementEnabled?: () => boolean;
  updateSessionMetadata?(
    sessionId: string,
    patch: SessionMetadataPatch,
  ): Promise<void>;
  /** The sessions under this boss; refuses a session that is not one. */
  sessionsUnderBoss?(bossId: string): string[];
  setSessionBoss?(
    sessionId: string,
    bossId: string,
    under: boolean,
  ): Promise<void>;
  projects(
    signal?: AbortSignal,
  ): Promise<{ items: ApiProject[]; catalog?: CatalogState }>;
  /**
   * One session without visiting the population. Catalog completeness
   * determines the error when the id cannot be resolved.
   */
  session?(
    id: string,
    signal?: AbortSignal,
  ): Promise<
    | ({ session: ApiSession; backingStore: ApiBackingStore } & Pick<
        ApiSessionDetail,
        "asyncQuestions"
      >)
    | undefined
  >;
  sessions(
    signal?: AbortSignal,
  ): Promise<{ items: ApiSession[]; catalog?: CatalogState }>;
  sessionPage?(
    query: SessionApiPageQuery,
    signal?: AbortSignal,
  ): Promise<{ items: ApiSession[]; hasMore: boolean; catalog: CatalogState }>;
  sessionSearch?: SessionSearchSource;
  sessionCatalog?(signal?: AbortSignal): Promise<CatalogState>;
  providers(signal?: AbortSignal): Promise<ApiProvider[]>;
  conversation?(
    sessionId: string,
    query: ConversationReadQuery,
    signal?: AbortSignal,
  ): Promise<ApiConversation>;
  /** The messages around one, by the transcript's own message ids. */
  conversationWindow?: ConversationWindowRead;
  /** Saved choices for a launch from this session, or from no session. */
  launchDefaults?(callerSessionId: string | undefined): LaunchDefaults;
  /** Whether access rules let a project's sessions run in this worktree. */
  mayFoldWorktree?: WorktreeFoldPolicy;
  conversationFiles?: Pick<ConversationFiles, "refresh">;
  followConversation?(
    sessionId: string,
    query: ConversationFollowQuery,
    signal?: AbortSignal,
  ): Promise<ApiConversationFollow>;
  subscribeSession?(sessionId: string, onChange: () => void): () => void;
  /** A launched session has just read this one's state or conversation. */
  sessionRead?(callerSessionId: string, sessionId: string): void;
  hiddenProjects?(username: string): Promise<ReadonlySet<string>>;
}
