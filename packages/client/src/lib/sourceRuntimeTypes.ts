import type { StoreApi } from "zustand/vanilla";
import type { SessionApi } from "../api/sessionClient";
import type {
  SessionCreatedEvent,
  SessionMetadataChangedEvent,
} from "./activityBus";
import type {
  ClientSummaryState,
  GlobalSessionsCollectionSnapshot,
  InboxCollectionSnapshot,
  InboxSnapshotView,
  ProjectCollectionSnapshot,
  ProjectQueueCollectionSnapshot,
  ProjectQueueGlobalCollectionSnapshot,
  ProjectsCollectionSnapshot,
  ProviderRuntimeStatusSnapshot,
} from "./clientSummaryCollections";
import type { ClientSummarySourceKey } from "./clientSummarySourceKey";
import type { SessionDetailMemoryCache } from "./sessionDetail/sessionDetailStore";
import type { SourceTransport } from "./transport";

interface GetSessionBaseInput {
  projectId: string;
  sessionId: string;
  /** Leave out the bodies Conversation View hides; see conversationDetailView. */
  view?: "conversation";
  /**
   * Send on this transport. Needed by a request decided from one source's
   * capabilities, because the default is whichever source is selected by then.
   */
  transport?: SourceTransport;
}

interface GetSessionBounds {
  afterMessageId?: string;
  tailCompactions?: number;
  beforeMessageId?: string;
  tailTurns?: number;
  tailFrom?: string;
}

type RequireAtLeastOne<T> = {
  [K in keyof T]-?: Required<Pick<T, K>> & Partial<Omit<T, K>>;
}[keyof T];

type GetSessionBoundedInput = GetSessionBaseInput &
  RequireAtLeastOne<GetSessionBounds> & {
    fullHistory?: never;
    fullHistoryReason?: never;
  };

type GetSessionFullHistoryInput = GetSessionBaseInput & {
  fullHistory: true;
  fullHistoryReason: string;
  afterMessageId?: never;
  tailCompactions?: never;
  beforeMessageId?: never;
  /** Optional server-side selector within the explicitly authorized full scope. */
  tailTurns?: number;
  /** Optional server-side start selector within the authorized full scope. */
  tailFrom?: string;
};

export type GetSessionInput =
  | GetSessionBoundedInput
  | GetSessionFullHistoryInput;

export type GetSessionResult = Awaited<ReturnType<SessionApi["getSession"]>>;

interface GetSessionMetadataInput {
  projectId: string;
  sessionId: string;
  /** The session's own source; see `GetSessionBaseInput`. */
  transport?: SourceTransport;
}

export type GetSessionMetadataResult = Awaited<
  ReturnType<SessionApi["getSessionMetadata"]>
>;

export interface HydrateSessionMessagesInput {
  projectId: string;
  sessionId: string;
  messageIds: readonly string[];
  /** The source that trimmed the messages; see `GetSessionBaseInput`. */
  transport: SourceTransport;
  signal?: AbortSignal;
}

export type HydrateSessionMessagesResult = Awaited<
  ReturnType<SessionApi["hydrateSessionMessages"]>
>;

export interface SourceApiClient {
  getSession(input: GetSessionInput): Promise<GetSessionResult>;
  getSessionMetadata(
    input: GetSessionMetadataInput,
  ): Promise<GetSessionMetadataResult>;
  hydrateSessionMessages(
    input: HydrateSessionMessagesInput,
  ): Promise<HydrateSessionMessagesResult>;
}

export interface SessionDetailRuntime {
  cache: SessionDetailMemoryCache;
}

export interface SourceSummaryRuntime {
  sourceKey: ClientSummarySourceKey;
  getStore(): StoreApi<ClientSummaryState>;
  getSnapshot(): ClientSummaryState;
  clear(): void;
  retainActivitySubscription(): () => void;
  retainDraftDecorations(): () => void;
  reportGlobalSessionsCollectionSnapshot(
    input: GlobalSessionsCollectionSnapshot,
    requestStartedAt?: number,
  ): void;
  reportInboxCollectionSnapshot(
    input: InboxCollectionSnapshot,
    requestStartedAt?: number,
    view?: InboxSnapshotView,
  ): void;
  reportProjectsCollectionSnapshot(
    input: ProjectsCollectionSnapshot,
    requestStartedAt?: number,
  ): void;
  reportProjectCollectionSnapshot(
    input: ProjectCollectionSnapshot,
    requestStartedAt?: number,
  ): void;
  reportProjectQueueCollectionSnapshot(
    input: ProjectQueueCollectionSnapshot,
    requestStartedAt?: number,
  ): void;
  reportProjectQueueGlobalCollectionSnapshot(
    input: ProjectQueueGlobalCollectionSnapshot,
    requestStartedAt?: number,
  ): void;
  reportProviderRuntimeStatusSnapshot(
    input: ProviderRuntimeStatusSnapshot,
    observedAt?: number,
  ): void;
  reportSessionCollectionCreated(
    event: SessionCreatedEvent,
    observedAt?: number,
  ): void;
  reportSessionCollectionMetadataChanged(
    event: SessionMetadataChangedEvent,
    observedAt?: number,
  ): void;
}

export interface YaSourceRuntime {
  sourceKey: ClientSummarySourceKey;
  transport: SourceTransport;
  api: SourceApiClient;
  summary: SourceSummaryRuntime;
  sessionDetails: SessionDetailRuntime;
}
