import type {
  AppSession,
  PublicSessionShareResponse,
  UrlProjectId,
} from "@yep-anywhere/shared";
import type { Context } from "hono";
import type { ProjectDisplayNameResolver } from "../projects/paths.js";
import type { PublicShareService } from "../services/PublicShareService.js";
import type { RelayClientStatus } from "../services/RelayClientService.js";
import type { createLocalResourcePathPolicy } from "./local-resource-policy.js";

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
      viewMode?: "full" | "range";
    },
  ) => Promise<Response>;
  /** YA data directory; used to authorize app-data attachment paths. */
  dataDir?: string;
  /**
   * The local file policy, for what a live file share's links reach outside
   * its project. Without it, a file share serves only in-project targets.
   */
  localFilePolicy?: Pick<
    ReturnType<typeof createLocalResourcePathPolicy>,
    "resolveAllowedFilePath"
  >;
}

export interface PublicShareRoutesDeps extends PublicSharePublicRoutesDeps {
  loadCompleteSession: (
    projectId: UrlProjectId,
    sessionId: string,
  ) => Promise<AppSession | null>;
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

export async function loadLivePublicShareResponse(
  deps: PublicSharePublicRoutesDeps,
  record: NonNullable<ReturnType<PublicShareService["getRecordBySecret"]>>,
): Promise<PublicSessionShareResponse | null> {
  const session = await deps.loadSession(
    record.source.projectId,
    record.source.sessionId,
  );
  return session
    ? deps.publicShareService.buildLiveResponse(record, session)
    : null;
}
