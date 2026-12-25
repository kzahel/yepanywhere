import type { SessionApiPageQuery } from "../services/session-api-collection.js";
import type { SessionRelationshipRead } from "../sessions/session-relationship-read.js";
import type { ApiBackingStore } from "./backing-store.js";
import type {
  ApiProject,
  ApiProvider,
  ApiServerMetadata,
  ApiSession,
  CatalogState,
} from "./contracts.js";
import type {
  ApiConversation,
  ApiConversationFollow,
  ConversationFollowQuery,
  ConversationReadQuery,
} from "./conversation.js";
import type { LaunchDefaults } from "./launch-resolution.js";
import type { ApiProviderUsage } from "./provider-usage.js";
import type { ScheduleApi } from "./schedule-handlers.js";
import type {
  ApiSelection,
  ApiSessionInspection,
  SelectionQuery,
} from "./selection-contracts.js";
import type { SessionCommands } from "./session-commands.js";
import type { SessionScopeQuery, SessionScopeText } from "./session-scope.js";
import type { SessionMetadataPatch } from "./session-metadata-contracts.js";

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
  commands?: SessionCommands;
  /** Attached by the profile's schedule runtime once it owns the store. */
  schedules?: ScheduleApi;
  managementEnabled?: () => boolean;
  updateSessionMetadata?(
    sessionId: string,
    patch: SessionMetadataPatch,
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
    { session: ApiSession; backingStore: ApiBackingStore } | undefined
  >;
  sessions(
    signal?: AbortSignal,
  ): Promise<{ items: ApiSession[]; catalog?: CatalogState }>;
  sessionPage?(
    query: SessionApiPageQuery,
    signal?: AbortSignal,
  ): Promise<{ items: ApiSession[]; hasMore: boolean; catalog: CatalogState }>;
  sessionCatalog?(signal?: AbortSignal): Promise<CatalogState>;
  providers(signal?: AbortSignal): Promise<ApiProvider[]>;
  conversation?(
    sessionId: string,
    query: ConversationReadQuery,
    signal?: AbortSignal,
  ): Promise<ApiConversation>;
  /** Saved choices for a launch from this session, or from no session. */
  launchDefaults?(callerSessionId: string | undefined): LaunchDefaults;
  /** Sessions that sent a message in the user's place, by message id. */
  messageSenders?(sessionId: string): ReadonlyMap<string, string>;
  sessionScope?(
    sessionId: string,
    query: SessionScopeQuery,
    signal?: AbortSignal,
  ): Promise<SessionScopeText>;
  followConversation?(
    sessionId: string,
    query: ConversationFollowQuery,
    signal?: AbortSignal,
  ): Promise<ApiConversationFollow>;
  subscribeSession?(sessionId: string, onChange: () => void): () => void;
  hiddenProjects?(username: string): Promise<ReadonlySet<string>>;
}
