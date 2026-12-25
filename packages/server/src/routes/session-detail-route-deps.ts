import type { UrlProjectId } from "@yep-anywhere/shared";
import type { ToolResultMediaStore } from "../media/ToolResultMediaStore.js";
import type { SessionMetadataService } from "../metadata/index.js";
import type { NotificationService } from "../notifications/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { ClearloopService } from "../services/ClearloopService.js";
import type { ModelInfoService } from "../services/ModelInfoService.js";
import type { SessionQueuePersistenceService } from "../services/SessionQueuePersistenceService.js";
import type { NestedHarnessRelationshipService } from "../sessions/NestedHarnessRelationshipService.js";
import type {
  SessionIdentity,
  SessionIdentityLookup,
} from "../sessions/SessionIdentityStore.js";
import type { ExternalSessionTracker } from "../supervisor/ExternalSessionTracker.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Message, Project } from "../supervisor/types.js";
import type { SessionProviderResolutionDeps } from "./session-provider-resolution.js";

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

/** The `SessionsDeps` fields the session-detail reads use. */
export interface SessionDetailRouteDeps extends SessionProviderResolutionDeps {
  supervisor: Supervisor;
  scanner: ProjectScanner;
  harnessRelationships?: Pick<
    NestedHarnessRelationshipService,
    "observeTranscript"
  >;
  onIssueWindow?: (
    source: { sessionId: string; projectId: string },
    messages: readonly Message[],
  ) => void;
  externalTracker?: ExternalSessionTracker;
  notificationService?: NotificationService;
  sessionMetadataService?: SessionMetadataService;
  modelInfoService?: ModelInfoService;
  sessionQueuePersistenceService?: SessionQueuePersistenceService;
  clearloopService?: ClearloopService;
  toolResultMediaStore?: ToolResultMediaStore;
  persistedAugmentDelayMs?: number;
  resolveAbsoluteFilePaths?: (
    paths: readonly string[],
  ) => Promise<ReadonlySet<string>>;
}
