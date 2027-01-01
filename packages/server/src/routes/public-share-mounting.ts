import type { HttpBindings } from "@hono/node-server";
import type {
  AppSession,
  PublicShareMemberState,
  PublicShareSession,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { Hono } from "hono";
import { join } from "node:path";
import { WS_INTERNAL_AUTHENTICATED } from "../middleware/internal-auth.js";
import {
  decodeProjectId,
  type ProjectDisplayNameResolver,
} from "../projects/paths.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { RemoteAccessService } from "../remote-access/index.js";
import {
  PublicShareCaptureError,
  type PublicShareService,
} from "../services/PublicShareService.js";
import type { RelayClientService } from "../services/RelayClientService.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import type { PaginationInfo } from "../sessions/pagination.js";
import { listedProjectId } from "../metadata/session-working-project.js";
import type { ProjectBossService } from "../services/ProjectBossService.js";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { deliveredTurnSenderIds } from "../sessions/delivered-turn-senders.js";
import type { VerifiedSubagents } from "../sessions/verified-subagents.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Message } from "../supervisor/types.js";
import { canonicalizeManagedAttachmentPath } from "../uploads/attachmentAccess.js";
import { createFilesRoutes } from "./files.js";
import type { createLocalResourcePathPolicy } from "./local-resource-policy.js";
import type { AdmittedFileIdentity } from "./mutable-file-cache.js";
import { createPublicFileShareRoutes } from "./public-file-shares.js";
import { createPublicShareManagementFreezeRoutes } from "./public-share-management-freeze.js";
import { createPublicShareManagementRoutes } from "./public-share-management.js";
import {
  createPublicSharePublicRoutes,
  createPublicShareRoutes,
} from "./public-shares.js";

/** The AppOptions services public-share mounting reads. */
export interface PublicShareMountOptions {
  publicShareService?: PublicShareService;
  remoteAccessService?: RemoteAccessService;
  relayClientService?: RelayClientService;
  serverSettingsService?: ServerSettingsService;
  sessionMetadataService?: SessionMetadataService;
}

/** createApp locals the public-share loaders close over. */
export interface PublicShareMountDeps {
  supervisor: Pick<Supervisor, "getProcessForSession">;
  externalTracker?: Pick<ExternalSessionTracker, "isExternal">;
  projectBosses?: Pick<ProjectBossService, "roster">;
  scanner: ProjectScanner;
  projectDisplayName: ProjectDisplayNameResolver;
  effectiveDataDir: string;
  localResourcePathPolicy: ReturnType<typeof createLocalResourcePathPolicy>;
}

/** Says that a session waits for its owner, and never for what. */
function publicShareSessionState(
  supervisor: PublicShareMountDeps["supervisor"],
  externalTracker: PublicShareMountDeps["externalTracker"],
  sessionId: string,
): PublicShareMemberState {
  const state = supervisor.getProcessForSession(sessionId)?.state.type;
  if (state === "in-turn") return "working";
  if (state === "waiting-input") return "waiting";
  if (state === "idle") return "idle";
  return externalTracker?.isExternal(sessionId) ? "unknown" : "stopped";
}

/**
 * Mounts the authenticated public-share management routes and the
 * secret-only public read routes. Session and file reads loop back through
 * `app.fetch` as an internally authenticated request, so `app` must already
 * carry the session detail, metadata and files routes when a request arrives.
 */
export function mountPublicShareRoutes(
  app: Hono<{ Bindings: HttpBindings }>,
  options: PublicShareMountOptions,
  {
    scanner,
    projectDisplayName,
    effectiveDataDir,
    localResourcePathPolicy,
    supervisor,
    externalTracker,
    projectBosses,
  }: PublicShareMountDeps,
): void {
  // Public read-only session shares. Creation is authenticated under /api;
  // public reads are secret-only and stay outside /api auth/mutation routes.
  if (options.publicShareService) {
    type PublicShareSessionDetailEnvelope = {
      messages?: AppSession["messages"];
      pagination?: PaginationInfo;
      publicShareReplace?: boolean;
      publicShareCapture?: { completedMessageCount?: unknown };
      session?: AppSession;
      transcriptComplete?: unknown;
    };

    const parsePublicShareSessionDetail = (
      body: PublicShareSessionDetailEnvelope,
      requireCompleteHistory: boolean,
    ): PublicShareSession | null => {
      if (!body.session || typeof body.session !== "object") return null;
      if (requireCompleteHistory) {
        const completedMessageCount =
          body.publicShareCapture?.completedMessageCount;
        if (
          // The reader could not supply all of it (a live owner's cap
          // evicted rows, or its log is unreadable now).
          body.transcriptComplete === false ||
          !Array.isArray(body.messages) ||
          body.pagination !== undefined ||
          body.session.messages !== undefined ||
          !Number.isInteger(body.session.messageCount) ||
          body.session.messageCount < 0 ||
          body.session.messageCount > body.messages.length ||
          !Number.isInteger(completedMessageCount) ||
          (completedMessageCount as number) < 0 ||
          (completedMessageCount as number) > body.messages.length
        ) {
          throw new PublicShareCaptureError(
            "Session detail did not provide complete history; retry frozen capture",
            "incomplete-history",
          );
        }
        return {
          ...body.session,
          messageCount: completedMessageCount as number,
          messages: body.messages.slice(0, completedMessageCount as number),
        };
      }
      const page = body.pagination;
      const history = {
        ...(page?.hasOlderMessages && page.truncatedBeforeMessageId
          ? { olderCursor: page.truncatedBeforeMessageId }
          : {}),
        ...(page ? { total: page.totalMessageCount } : {}),
        ...(body.publicShareReplace ? { replace: true } : {}),
      };
      return {
        ...body.session,
        history,
        messages: Array.isArray(body.session.messages)
          ? body.session.messages
          : (body.messages ?? []),
      };
    };

    /**
     * Reads a session for a share. A share keeps the project it was made for,
     * whose files it may serve; one made before its worktree was filed under
     * the main project is answered there, and nowhere else it is sent.
     */
    const fetchSession = async (
      projectId: UrlProjectId,
      sessionId: string,
      rest: string,
    ): Promise<Response> => {
      const read = (id: UrlProjectId) =>
        app.fetch(
          new Request(
            `http://127.0.0.1/api/projects/${id}/sessions/${encodeURIComponent(sessionId)}${rest}`,
            { headers: { "X-Yep-Anywhere": "true" } },
          ),
          { [WS_INTERNAL_AUTHENTICATED]: true },
        );
      const response = await read(projectId);
      if (response.status !== 307) return response;
      const listed = listedProjectId(options.sessionMetadataService, projectId);
      return listed === projectId ? response : read(listed);
    };

    const fetchPublicShareSession = async (
      projectId: UrlProjectId,
      sessionId: string,
      query: {
        afterMessageId?: string;
        beforeMessageId?: string;
        requireCompleteHistory?: boolean;
      } = {},
    ): Promise<AppSession | null> => {
      const searchParams = new URLSearchParams({ publicShare: "1" });
      if (query.afterMessageId) {
        searchParams.set("afterMessageId", query.afterMessageId);
      }
      if (query.beforeMessageId) {
        searchParams.set("beforeMessageId", query.beforeMessageId);
      }
      if (query.requireCompleteHistory) {
        searchParams.set("fullHistory", "1");
        searchParams.set("fullHistoryReason", "public-share-capture");
      }
      const response = await fetchSession(
        projectId,
        sessionId,
        `?${searchParams}`,
      );
      if (!response.ok) {
        if (query.requireCompleteHistory && response.status !== 404) {
          throw new PublicShareCaptureError(
            "Complete session history is temporarily unavailable; retry frozen capture",
            "incomplete-history",
          );
        }
        return null;
      }
      let body: PublicShareSessionDetailEnvelope;
      try {
        body = (await response.json()) as PublicShareSessionDetailEnvelope;
      } catch (error) {
        if (query.requireCompleteHistory) {
          throw new PublicShareCaptureError(
            "Complete session history response was invalid; retry frozen capture",
            "incomplete-history",
          );
        }
        throw error;
      }
      return parsePublicShareSessionDetail(
        body,
        query.requireCompleteHistory ?? false,
      );
    };

    const loadPublicShareSession = (
      projectId: UrlProjectId,
      sessionId: string,
      options?: { afterMessageId?: string; beforeMessageId?: string },
    ): Promise<AppSession | null> =>
      fetchPublicShareSession(projectId, sessionId, options);

    const loadCompletePublicShareSession = (
      projectId: UrlProjectId,
      sessionId: string,
    ): Promise<AppSession | null> =>
      fetchPublicShareSession(projectId, sessionId, {
        requireCompleteHistory: true,
      });

    const readSubagents = async <T>(
      projectId: UrlProjectId,
      sessionId: string,
      suffix: string,
    ): Promise<T | null> => {
      const response = await fetchSession(
        projectId,
        sessionId,
        `/agents${suffix}`,
      );
      return response.ok ? ((await response.json()) as T) : null;
    };

    const loadPublicShareSessionUpdatedAt = async (
      projectId: UrlProjectId,
      sessionId: string,
    ): Promise<string | null> => {
      const response = await fetchSession(projectId, sessionId, "/metadata");
      if (!response.ok) {
        return null;
      }
      const body = (await response.json()) as {
        session?: { updatedAt?: string | null };
      };
      return body.session?.updatedAt ?? null;
    };

    const loadPublicShareSessionSummary = async (
      projectId: UrlProjectId,
      sessionId: string,
    ): Promise<Pick<
      AppSession,
      | "customTitle"
      | "fullTitle"
      | "initialPrompt"
      | "provider"
      | "title"
      | "updatedAt"
    > | null> => {
      const response = await fetchSession(projectId, sessionId, "/metadata");
      if (!response.ok) {
        return null;
      }
      const body = (await response.json()) as {
        session?: Pick<
          AppSession,
          | "customTitle"
          | "fullTitle"
          | "initialPrompt"
          | "provider"
          | "title"
          | "updatedAt"
        >;
      };
      return body.session ?? null;
    };

    const fetchPublicShareProjectFile = async (
      projectId: UrlProjectId,
      filePath: string,
      fileOptions: {
        download?: boolean;
        highlight?: boolean;
        lineEnd?: number;
        lineNumber?: number;
        raw?: boolean;
        projectRoot?: string;
        admittedFile?: AdmittedFileIdentity;
        viewMode?: "full" | "range";
        rangeHeaders?: Record<string, string>;
      },
    ): Promise<Response> => {
      const searchParams = new URLSearchParams({ path: filePath });
      if (fileOptions.highlight) {
        searchParams.set("highlight", "true");
      }
      if (fileOptions.lineNumber !== undefined) {
        searchParams.set("line", String(fileOptions.lineNumber));
      }
      if (fileOptions.lineEnd !== undefined) {
        searchParams.set("lineEnd", String(fileOptions.lineEnd));
      }
      if (fileOptions.viewMode === "range") {
        searchParams.set("view", "range");
      }
      if (fileOptions.download) {
        searchParams.set("download", "true");
      }
      const route = fileOptions.raw ? "files/raw" : "files";
      const projectRoot = fileOptions.projectRoot ?? decodeProjectId(projectId);
      const attachmentPath = canonicalizeManagedAttachmentPath(
        filePath,
        effectiveDataDir,
      );
      const shareFiles = createFilesRoutes({
        scanner: {
          getProject: async () => ({ path: projectRoot }),
          isHiddenProjectPath: () => false,
          listProjects: async () => [],
        },
        ...(attachmentPath
          ? {
              allowedPaths: () => [
                join(effectiveDataDir, "projects"),
                join(effectiveDataDir, "uploads"),
              ],
              includeProjects: () => false,
            }
          : {
              strictProjectFileAccess: true,
              admittedFile: fileOptions.admittedFile,
            }),
      });
      return await shareFiles.request(
        `/${projectId}/${route}?${searchParams}`,
        { headers: fileOptions.rangeHeaders },
      );
    };

    const publicShareDeps = {
      publicShareService: options.publicShareService,
      listProjectRoots: async () =>
        (await scanner.listSettledProjects()).projects.map(({ path }) => path),
      loadSession: loadPublicShareSession,
      loadCompleteSession: loadCompletePublicShareSession,
      projectDisplayName,
      loadSubagents: (
        projectId: UrlProjectId,
        sessionId: string,
        { fresh }: { fresh?: boolean } = {},
      ) =>
        readSubagents<VerifiedSubagents>(
          projectId,
          sessionId,
          `?publicShare=1${fresh ? "&fresh=1" : ""}`,
        ),
      loadSubagentMessages: async (
        projectId: UrlProjectId,
        sessionId: string,
        nativeId: string,
      ) =>
        (
          await readSubagents<{ messages: Message[] }>(
            projectId,
            sessionId,
            `/${encodeURIComponent(nativeId)}?publicShare=1`,
          )
        )?.messages ?? null,
      getTurnSenders: (sessionId: string) =>
        options.sessionMetadataService
          ? deliveredTurnSenderIds(sessionId, options.sessionMetadataService)
          : new Map(),
      getSessionState: (sessionId: string) =>
        publicShareSessionState(supervisor, externalTracker, sessionId),
      ...(projectBosses
        ? { loadBossRoster: () => projectBosses.roster() }
        : {}),
      loadSessionUpdatedAt: loadPublicShareSessionUpdatedAt,
      loadSessionSummary: loadPublicShareSessionSummary,
      fetchProjectFile: fetchPublicShareProjectFile,
      dataDir: effectiveDataDir,
      localFilePolicy: localResourcePathPolicy.settled,
      getRelayConfig: () =>
        options.remoteAccessService?.getRelayConfig() ?? null,
      getPublicSharesEnabled: () =>
        options.serverSettingsService?.getSetting("publicSharesEnabled") ??
        false,
      getRemoteAccessEnabled: () =>
        options.remoteAccessService?.isEnabled() ?? false,
      getRelayStatus: () =>
        options.relayClientService?.getState().status ?? null,
      getYaClientBaseUrl: () =>
        options.serverSettingsService?.getSetting("yaClientBaseUrl"),
      getPublicShareViewerBaseUrl: () =>
        options.serverSettingsService?.getSetting("publicShareViewerBaseUrl"),
    };

    app.route("/api/public-shares", createPublicShareRoutes(publicShareDeps));
    app.route("/api", createPublicFileShareRoutes(publicShareDeps));
    app.route(
      "/api",
      createPublicShareManagementRoutes({
        publicShareService: options.publicShareService,
      }),
    );
    app.route("/api", createPublicShareManagementFreezeRoutes(publicShareDeps));
    app.route(
      "/public-api/shares",
      createPublicSharePublicRoutes(publicShareDeps),
    );
  }
}
