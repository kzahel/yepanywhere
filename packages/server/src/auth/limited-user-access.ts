import {
  fromUrlProjectId,
  isUrlProjectId,
  isYaSessionId,
  type UrlProjectId,
  withPathGrantProjects,
} from "@yep-anywhere/shared";
import type { AppResult } from "../app-result.js";
import type {
  ProjectMetadataService,
  SessionMetadataService,
} from "../metadata/index.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { RetainedSessionCollections } from "../services/RetainedSessionCollections.js";
import type { ServerSettingsService } from "../services/ServerSettingsService.js";
import { readPublicSessionRows } from "../sessions/public-session-catalog.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { limitedActivityEvent } from "./activityEventAccess.js";
import type { LimitedUsersService } from "./LimitedUsersService.js";
import { limitedSocketMayOpen } from "./limitedSocketAccess.js";
import { levelFor } from "./limitedUserPolicy.js";
import { SessionAccessResolver } from "./sessionAccess.js";
import { listedProjectId } from "../metadata/session-working-project.js";

type KnownProjects = () => Iterable<{ id: string; path: string }>;

/** The AppOptions values limited-user access reads. */
interface LimitedUserAccessOptions {
  limitedUsersService?: LimitedUsersService;
  serverSettingsService?: ServerSettingsService;
  sessionMetadataService?: SessionMetadataService;
}

interface LimitedUserAccessDeps {
  sessionReadLifetime: AbortController;
  /**
   * The projects a directory grant can cover, for surfaces that list a user's
   * projects. Empty until the scanner exists; per-project checks decode the
   * project's path from its id and need no list.
   */
  getKnownProjects: KnownProjects;
  /** Undefined until the supervisor is constructed, after this. */
  getSupervisor: () => Supervisor | undefined;
  /** Undefined until the retained catalog is built, after this. */
  getRetainedCollections: () => RetainedSessionCollections | undefined;
}

/**
 * What a limited user may reach now: their active grants, the sessions those
 * grants open, and the same checks for a websocket's subscriptions and events.
 */
export function createLimitedUserAccess(
  options: LimitedUserAccessOptions,
  {
    sessionReadLifetime,
    getKnownProjects,
    getSupervisor,
    getRetainedCollections,
  }: LimitedUserAccessDeps,
) {
  const limitedUsersService = options.limitedUsersService;
  const isLimitedUsersEnabled = (): boolean =>
    limitedUsersService !== undefined &&
    options.serverSettingsService?.getSetting("limitedUsersEnabled") === true;
  // Turning the feature off keeps the records but lets no limited login act.
  const getActiveLimitedGrants = (username: string) => {
    if (!isLimitedUsersEnabled()) return null;
    const grants = limitedUsersService?.getActiveGrants(username) ?? null;
    return grants && withPathGrantProjects(grants, getKnownProjects());
  };
  const sessionAccessResolver = new SessionAccessResolver({
    getCreationSession: (sessionId) => {
      if (sessionReadLifetime.signal.aborted || !isYaSessionId(sessionId))
        return undefined;
      const metadata = options.sessionMetadataService;
      const identity = metadata?.identities?.resolveYa(sessionId);
      return identity && metadata?.creations?.statusForSession(sessionId)
        ? {
            projectId: identity.projectId,
            provider: identity.provider,
            nativeBound: identity.native !== null,
          }
        : undefined;
    },
    getLiveSession: (sessionId) => {
      const process = getSupervisor()?.getProcessForSession(sessionId);
      if (!process) return undefined;
      return {
        projectId: process.projectId,
        provider: process.provider,
        lastActivityMs: process.lastProviderMessageTime?.getTime() ?? null,
        sandboxed:
          process.sandboxEnforcement?.effective === "project-write" &&
          process.sandboxEnforcement.networkFirewall !== false,
      };
    },
    // The one retained catalog All Sessions and Inbox read, built below.
    getCatalogVersion: () =>
      sessionReadLifetime.signal.aborted
        ? undefined
        : `${getRetainedCollections()?.getVersion() ?? ""}/${options.sessionMetadataService?.creations?.generation ?? 0}/${options.sessionMetadataService?.worktreeLinks?.revision ?? 0}`,
    readCatalogRows: async (sessionId) => {
      const catalog = getRetainedCollections();
      if (!catalog)
        throw new Error("Session catalog read before initialization");
      const read = () =>
        readPublicSessionRows(
          catalog,
          sessionId,
          options.sessionMetadataService,
          sessionReadLifetime.signal,
        );
      let rows = await read();
      const { complete, refreshing, refreshError } = catalog.getState();
      if (!complete && (refreshing || refreshError === undefined)) {
        await catalog.refresh();
        rows = await read();
      }
      return rows.map((row) => ({
        ...row,
        provider: row.provider ?? row.catalogFamily,
      }));
    },
    getSessionMetadata: (sessionId) =>
      options.sessionMetadataService?.getMetadata(sessionId),
    listedProjectId: (projectId) =>
      isUrlProjectId(projectId)
        ? listedProjectId(options.sessionMetadataService, projectId)
        : projectId,
  });
  const identityAccess: Pick<
    AppResult,
    "limitedUsers" | "activityEventForIdentity" | "authorizeSubscription"
  > = {
    limitedUsers: limitedUsersService
      ? {
          isEnabled: isLimitedUsersEnabled,
          hasUsers: () => limitedUsersService.hasUsers(),
          getSrpChallengeInputs: (username) =>
            limitedUsersService.getSrpChallengeInputs(username),
        }
      : undefined,
    activityEventForIdentity: (username, event) => {
      if (!username) return event;
      const grants = getActiveLimitedGrants(username);
      if (!grants) return null;
      return limitedActivityEvent(event, {
        isProjectAccessible: (projectId) =>
          levelFor(grants, projectId) !== "none",
        knownSessionProject: (sessionId) =>
          sessionAccessResolver.resolveKnown(sessionId)?.projectId,
      });
    },
    authorizeSubscription: async ({ username, target }) => {
      // The superuser (no limited identity on the socket) subscribes freely.
      if (!username) return true;
      const grants = getActiveLimitedGrants(username);
      if (!grants) return false;
      return limitedSocketMayOpen(
        sessionAccessResolver,
        { username, grants },
        target,
      );
    },
  };
  return {
    isLimitedUsersEnabled,
    getActiveLimitedGrants,
    sessionAccessResolver,
    identityAccess,
  };
}

/** The AppOptions values that name the server's projects. */
interface KnownProjectOptions {
  projectMetadataService?: ProjectMetadataService;
  sessionMetadataService?: SessionMetadataService;
}

/** Every project the server knows of now, whether or not a scan listed it. */
export function createKnownProjectsForGrants(
  options: KnownProjectOptions,
  {
    scanner,
    sessionReadLifetime,
  }: { scanner: ProjectScanner; sessionReadLifetime: AbortController },
): KnownProjects {
  const listed = (id: UrlProjectId) =>
    listedProjectId(options.sessionMetadataService, id);
  return () => {
    const known = new Map<string, string>();
    for (const project of scanner.cachedProjects())
      known.set(project.id, project.path);
    // Added projects are known before any scan, including one a limited
    // user created a moment ago.
    // An added worktree is listed as part of the project it belongs to.
    for (const [id, metadata] of Object.entries(
      options.projectMetadataService?.getAllProjects() ?? {},
    ))
      if (listed(id as UrlProjectId) === id) known.set(id, metadata.path);
    if (!sessionReadLifetime.signal.aborted)
      for (const row of options.sessionMetadataService?.creations?.listProjections() ??
        []) {
        if (row.deleted) continue;
        const id = listed(
          options.sessionMetadataService?.getMetadata(row.sessionId)
            ?.workingProjectId ?? row.projectId,
        );
        known.set(id, fromUrlProjectId(id));
      }
    return [...known].map(([id, path]) => ({ id, path }));
  };
}
