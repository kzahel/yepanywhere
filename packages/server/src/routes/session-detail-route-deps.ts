import type { UrlProjectId } from "@yep-anywhere/shared";
import type {
  SessionIdentity,
  SessionIdentityLookup,
} from "../sessions/SessionIdentityStore.js";
import type { Project } from "../supervisor/types.js";
import type { SessionProviderResolutionDeps } from "./session-provider-resolution.js";
import type { SessionsDeps } from "./sessions-deps.js";

export interface ResolvedSessionProjects {
  transcriptProject: Project;
  transcriptProjectId: UrlProjectId;
  workingProject: Project;
  workingProjectId: UrlProjectId;
  identityLookup: SessionIdentityLookup;
}

/** The project routing a session-detail read resolved for its request. */
type SessionProjectRouting =
  | { error: string; status: 404 }
  | {
      redirectProjectId: UrlProjectId;
    }
  | ResolvedSessionProjects;

/**
 * Route-factory closures the session-detail reads share with routes that stay
 * in `createSessionsRoutes`; passed in rather than imported back.
 */
export interface SessionDetailRouting {
  resolveSessionProjectRouting: (
    requestProjectId: UrlProjectId,
    sessionId: string,
  ) => Promise<SessionProjectRouting>;
  buildSessionProjectRedirectPath: (
    canonicalProjectId: UrlProjectId,
    sessionId: string,
    suffix: string,
    requestUrl: string,
  ) => string;
  getGrokNativeProjectId: (
    sessionId: string,
    currentProjectId: UrlProjectId,
  ) => Promise<UrlProjectId | null>;
  buildGrokNativeRedirectPath: (
    canonicalProjectId: UrlProjectId,
    sessionId: string,
    suffix: "" | "/metadata",
    requestUrl: string,
  ) => string;
  rewindRecordIdsFor: (sessionId: string) => string[] | undefined;
  storedIdentityFor: (sessionId: string) => SessionIdentity | undefined;
}

export type SessionDetailRouteDeps = SessionProviderResolutionDeps &
  Pick<
    SessionsDeps,
    | "supervisor"
    | "scanner"
    | "harnessRelationships"
    | "onIssueWindow"
    | "externalTracker"
    | "notificationService"
    | "sessionMetadataService"
    | "modelInfoService"
    | "sessionQueuePersistenceService"
    | "clearloopService"
    | "toolResultMediaStore"
    | "persistedAugmentDelayMs"
    | "resolveAbsoluteFilePaths"
  >;
