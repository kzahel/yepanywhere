import type {
  AppSession,
  ProjectBossRoster,
  PublicShareMemberState,
  PublicShareSession,
  PublicSessionShareResponse,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { Context } from "hono";
import type { ProjectDisplayNameResolver } from "../projects/paths.js";
import { attributeShareSenders } from "../sessions/delivered-turn-senders.js";
import type { VerifiedSubagents } from "../sessions/verified-subagents.js";
import type {
  PublicShareRecord,
  PublicShareService,
} from "../services/PublicShareService.js";
import {
  type PublicShareMemberView,
  publicShareSenderKeys,
} from "../services/public-share-members.js";
import type { Message } from "../supervisor/types.js";
import { messageId } from "./session-message-id.js";
import type { RelayClientStatus } from "../services/RelayClientService.js";
import type { SettledResourcePathPolicy } from "./local-resource-policy.js";
import type { AdmittedFileIdentity } from "./mutable-file-cache.js";

export interface RelayConfigForPublicShare {
  url: string;
  username: string;
}

export interface PublicSharePublicRoutesDeps {
  publicShareService: PublicShareService;
  loadSession: (
    projectId: UrlProjectId,
    sessionId: string,
    options?: { afterMessageId?: string; beforeMessageId?: string },
  ) => Promise<AppSession | null>;
  /** The subagents the provider's records prove; null where unreadable. */
  loadSubagents?: (
    projectId: UrlProjectId,
    sessionId: string,
    options?: { fresh?: boolean },
  ) => Promise<VerifiedSubagents | null>;
  /** One of those subagents' whole transcript so far. */
  loadSubagentMessages?: (
    projectId: UrlProjectId,
    sessionId: string,
    nativeId: string,
  ) => Promise<Message[] | null>;
  /** Which session sent each delivered turn, by message id. */
  getTurnSenders?: (sessionId: string) => ReadonlyMap<string, string>;
  getSessionState?: (sessionId: string) => PublicShareMemberState;
  loadSessionUpdatedAt?: (
    projectId: UrlProjectId,
    sessionId: string,
  ) => Promise<string | null>;
  loadSessionSummary?: (
    projectId: UrlProjectId,
    sessionId: string,
  ) => Promise<Pick<
    AppSession,
    | "customTitle"
    | "fullTitle"
    | "initialPrompt"
    | "provider"
    | "title"
    | "updatedAt"
  > | null>;
  getRelayConfig?: () => RelayConfigForPublicShare | null;
  getPublicSharesEnabled?: () => boolean;
  getRemoteAccessEnabled?: () => boolean;
  getRelayStatus?: () => RelayClientStatus | null;
  getYaClientBaseUrl?: () => string | null | undefined;
  /** @deprecated Use getYaClientBaseUrl. */
  getPublicShareViewerBaseUrl?: () => string | null | undefined;
  fetchProjectFile?: (
    projectId: UrlProjectId,
    path: string,
    options: {
      download?: boolean;
      highlight?: boolean;
      lineEnd?: number;
      lineNumber?: number;
      raw?: boolean;
      projectRoot?: string;
      /** The file the local file policy admitted; any other is not served. */
      admittedFile?: AdmittedFileIdentity;
      viewMode?: "full" | "range";
      /** The viewer's `Range` and `If-Range`, for a raw read. */
      rangeHeaders?: Record<string, string>;
    },
  ) => Promise<Response>;
  /** YA data directory; used to authorize app-data attachment paths. */
  dataDir?: string;
  /**
   * The local file policy, for what a live share reaches outside its project:
   * a file share's links, and the media a session's transcript shows. Without
   * it, a share serves only in-project targets.
   * Settled: a share's reader waits rather than be served from a project only
   * a saved list still names.
   */
  localFilePolicy?: Pick<
    SettledResourcePathPolicy,
    "discovery" | "resolveAllowedFilePath"
  >;
}

export interface PublicShareRoutesDeps extends PublicSharePublicRoutesDeps {
  loadCompleteSession: (
    projectId: UrlProjectId,
    sessionId: string,
  ) => Promise<AppSession | null>;
  /** Which sessions are under which boss, for the owner to select from. */
  loadBossRoster?: () => Promise<ProjectBossRoster>;
  /** Names the shared session's project; defaults to the path's name. */
  projectDisplayName?: ProjectDisplayNameResolver;
}

export function publicShareStoreUnavailable(
  c: Context,
  deps: PublicSharePublicRoutesDeps,
): Response | null {
  const readiness = deps.publicShareService.getReadiness();
  if (readiness.state === "ready") return null;
  c.header("Retry-After", "2");
  return c.json(
    {
      error:
        readiness.state === "failed"
          ? "Public share storage is unavailable"
          : `Public share store is ${readiness.state}`,
      retryable:
        readiness.state === "opening" || readiness.state === "migrating",
      storageState: readiness.state,
    },
    503,
  );
}

export function notFound(c: Context) {
  return c.json({ error: "Share not found" }, 404);
}

export function selectedRepresentationUnavailable(
  c: Context,
  deps: PublicSharePublicRoutesDeps,
  record: NonNullable<ReturnType<PublicShareService["getRecordBySecret"]>>,
  viewerId?: string,
): Response | null {
  if (
    deps.publicShareService.getSelectedRepresentationAvailability(
      record,
      viewerId,
    ) !== "repair-required"
  ) {
    return null;
  }
  return c.json(
    {
      error:
        "This migrated frozen share needs source-session repair before it can be served",
      repairRequired: true,
      retryable: false,
    },
    503,
  );
}

/** What freezing a share reads. */
export type PublicShareCaptureDeps = Pick<
  PublicShareRoutesDeps,
  | "publicShareService"
  | "loadCompleteSession"
  | "loadSubagents"
  | "loadSubagentMessages"
  | "getTurnSenders"
  | "dataDir"
>;

/** A subagent as a session of its own, named by its member key. */
export async function loadPublicShareSubagent(
  deps: Pick<PublicSharePublicRoutesDeps, "loadSubagentMessages">,
  {
    source,
    title,
    subagent,
  }: Pick<PublicShareRecord, "source" | "title"> &
    Pick<Required<PublicShareMemberView["member"]>, "subagent">,
  options: { afterMessageId?: string } = {},
): Promise<PublicShareSession | null> {
  const { parent, nativeId } = subagent;
  if (!parent.provider) return null;
  const loaded = await deps.loadSubagentMessages?.(
    parent.projectId,
    parent.sessionId,
    nativeId,
  );
  if (!loaded) return null;
  // Here it is the transcript, not an inset in its parent's.
  const all = loaded.map(({ isSubagent: _inset, ...message }) => message);
  const times = all.flatMap(({ timestamp }) =>
    typeof timestamp === "string" ? [timestamp] : [],
  );
  const { afterMessageId } = options;
  const anchor = afterMessageId
    ? all.map(messageId).lastIndexOf(afterMessageId)
    : -1;
  const epoch = new Date(0).toISOString();
  return {
    id: source.sessionId,
    projectId: source.projectId,
    title,
    fullTitle: title,
    createdAt: times[0] ?? epoch,
    updatedAt: times.at(-1) ?? epoch,
    messageCount: all.length,
    ownership: { owner: "none" },
    provider: parent.provider,
    messages: all.slice(anchor + 1) as AppSession["messages"],
    history: {
      total: all.length,
      ...(afterMessageId && anchor < 0 ? { replace: true } : {}),
    },
  };
}

/** The live session or subagent a share, or one of its members, shows. */
export async function loadLivePublicShareResponse(
  deps: PublicSharePublicRoutesDeps,
  record: PublicShareRecord,
  options?: { afterMessageId?: string; beforeMessageId?: string },
): Promise<PublicSessionShareResponse | null> {
  const subagent = record.member?.subagent;
  const session = subagent
    ? await loadPublicShareSubagent(deps, { ...record, subagent }, options)
    : await deps.loadSession(
        record.source.projectId,
        record.source.sessionId,
        options,
      );
  if (!session) return null;
  const response = deps.publicShareService.buildLiveResponse(record, session);
  const { sessionId } = record.source;
  const senders = subagent ? undefined : deps.getTurnSenders?.(sessionId);
  if (senders?.size)
    response.session.messages = attributeShareSenders(
      response.session.messages,
      sessionId,
      senders,
      publicShareSenderKeys(record.member?.root ?? record.source, [
        record.selection,
      ]),
    );
  return response;
}
