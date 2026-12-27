import {
  type ProviderName,
  type UrlProjectId,
  isUrlProjectId,
  parseNativeSessionId,
} from "@yep-anywhere/shared";
import type { SessionMetadataService } from "../metadata/SessionMetadataService.js";
import { listLinkedWorktrees } from "../git/worktrees.js";
import { decodeProjectId, encodeProjectId } from "../projects/paths.js";
import type { GetProjectOptions, ProjectScanner } from "../projects/scanner.js";
import { GrokSessionReader } from "../sessions/grok-reader.js";
import { getSessionSources } from "../sessions/provider-resolution.js";
import { creationStatusForSession } from "../sessions/session-creation-view.js";
import type {
  SessionIdentity,
  SessionIdentityLookup,
} from "../sessions/SessionIdentityStore.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import type { Project } from "../supervisor/types.js";
import {
  AMBIGUOUS_TRANSCRIPT,
  findSessionFolder,
} from "./session-folder-lookup.js";
import {
  providerResolutionDeps,
  type SessionProviderResolutionDeps,
} from "./session-provider-resolution.js";
import { listedProjectId } from "../metadata/session-working-project.js";

/**
 * Decide whether a session request made under `requestProjectId` should be
 * redirected to a different canonical project.
 *
 * Two things can claim a session's canonical project:
 *  - an explicit `workingProjectId` pin (persisted metadata, set e.g. by the
 *    "move session to project" action), and
 *  - the project a live process is currently running the session under.
 *
 * The pin wins. When a pin is present we route to it and, once the request is
 * already AT the pin, we stop — we do NOT bounce to a live process running
 * under some other project. That bounce is what produced an infinite redirect
 * loop: with pin=A and an active process under B, a request for A redirected to
 * B (process rule), and a request for B redirected back to A (pin rule), so the
 * client ping-ponged forever and the session was unviewable. Only when there is
 * no pin does an active process's project become canonical (the session is
 * genuinely owned there).
 */
export function resolveCanonicalProjectRedirect(params: {
  requestProjectId: UrlProjectId;
  workingProjectId: UrlProjectId | undefined;
  activeProcessProjectId: string | undefined;
}): UrlProjectId | null {
  const { requestProjectId, workingProjectId, activeProcessProjectId } = params;

  if (workingProjectId) {
    return workingProjectId === requestProjectId ? null : workingProjectId;
  }

  if (
    typeof activeProcessProjectId === "string" &&
    isUrlProjectId(activeProcessProjectId) &&
    activeProcessProjectId !== requestProjectId
  ) {
    return activeProcessProjectId;
  }

  return null;
}

export interface SessionProjectRoutingDeps
  extends SessionProviderResolutionDeps {
  supervisor: Pick<Supervisor, "getProcessForSession">;
  scanner: Pick<ProjectScanner, "getProject" | "getOrCreateProject">;
  sessionMetadataService?: SessionMetadataService;
}

/**
 * The per-factory project-routing closures shared by the session-detail
 * reads and preview refresh. Called once per sessions route factory, so the
 * lazily created unscoped Grok reader is one instance per factory call.
 */
export function createSessionProjectRouting(
  deps: SessionProjectRoutingDeps,
  storedIdentityFor: (sessionId: string) => SessionIdentity | undefined,
) {
  let unscopedGrokReader: GrokSessionReader | null | undefined;
  const getUnscopedGrokReader = (): GrokSessionReader | null => {
    if (unscopedGrokReader !== undefined) {
      return unscopedGrokReader;
    }
    unscopedGrokReader = deps.grokSessionsDir
      ? new GrokSessionReader({ sessionsDir: deps.grokSessionsDir })
      : null;
    return unscopedGrokReader;
  };

  const getGrokNativeProjectId = async (
    sessionId: string,
    currentProjectId: UrlProjectId,
  ): Promise<UrlProjectId | null> => {
    const reader = getUnscopedGrokReader();
    if (!reader) {
      return null;
    }
    const projectPath = await reader.getSessionProjectPath(sessionId);
    if (!projectPath) {
      return null;
    }
    const canonicalProjectId = listedProjectId(
      deps.sessionMetadataService,
      encodeProjectId(projectPath),
    );
    return canonicalProjectId === currentProjectId ? null : canonicalProjectId;
  };

  const buildGrokNativeRedirectPath = (
    canonicalProjectId: UrlProjectId,
    sessionId: string,
    suffix: "" | "/metadata",
    requestUrl: string,
  ): string => {
    const search = new URL(requestUrl).search;
    return `/api/projects/${canonicalProjectId}/sessions/${encodeURIComponent(
      sessionId,
    )}${suffix}${search}`;
  };

  const buildSessionProjectRedirectPath = (
    canonicalProjectId: UrlProjectId,
    sessionId: string,
    suffix: string,
    requestUrl: string,
  ): string => {
    const search = new URL(requestUrl).search;
    return `/api/projects/${canonicalProjectId}/sessions/${encodeURIComponent(
      sessionId,
    )}${suffix}${search}`;
  };

  type OpenProject = (
    projectId: UrlProjectId,
    options?: GetProjectOptions,
  ) => Promise<Project | null>;

  const openCurrent: OpenProject = (projectId, options) =>
    deps.scanner.getOrCreateProject(projectId, undefined, options);

  /**
   * Whether this project's sessions may also be in other git worktrees: those
   * filed with it, or one git has registered that no discovery has filed yet.
   */
  const hasWorktrees = async (projectId: UrlProjectId) =>
    !!deps.sessionMetadataService?.worktreeLinks?.foldersBeside(projectId)
      .length ||
    (await listLinkedWorktrees(decodeProjectId(projectId))).length > 0;

  /** Whether any provider has this session's transcript in this project. */
  const hasTranscript = async (project: Project, sessionId: string) => {
    for (const { reader } of getSessionSources(
      project,
      providerResolutionDeps(deps),
      deps.sessionMetadataService?.getProvider(sessionId) as
        | ProviderName
        | undefined,
    ))
      if (await reader.getNativeSessionRef?.(parseNativeSessionId(sessionId)))
        return true;
    return false;
  };

  const resolveSessionProjectRouting = async (
    requestProjectId: UrlProjectId,
    sessionId: string,
  ): Promise<
    | { error: string; status: 404 }
    | {
        redirectProjectId: UrlProjectId;
      }
    | {
        transcriptProject: Project;
        transcriptProjectId: UrlProjectId;
        workingProject: Project;
        workingProjectId: UrlProjectId;
        identityLookup: SessionIdentityLookup;
      }
  > => {
    const identity = storedIdentityFor(sessionId);
    if (
      deps.signal?.aborted ||
      (identity &&
        creationStatusForSession(
          deps.sessionMetadataService,
          identity.sessionId,
          deps.signal,
        )?.state === "deleted")
    ) {
      return { error: "Session not found", status: 404 };
    }
    const listed = <T extends UrlProjectId | undefined>(id: T) =>
      id && listedProjectId(deps.sessionMetadataService, id);
    const workingProjectId = listed(
      deps.sessionMetadataService?.getMetadata(sessionId)?.workingProjectId,
    );
    const activeProcess = deps.supervisor.getProcessForSession(sessionId);
    const redirectProjectId = resolveCanonicalProjectRedirect({
      requestProjectId,
      workingProjectId,
      activeProcessProjectId:
        typeof activeProcess?.projectId === "string"
          ? activeProcess.projectId
          : // An address saved before its folder was filed under a project names
            // that folder, whether or not the session has a stored identity.
            listed(identity?.projectId ?? requestProjectId),
    });
    if (redirectProjectId) {
      return { redirectProjectId };
    }

    // The project as last discovered, so that opening a session does not wait
    // for every provider's store to be read. One discovery has not listed yet
    // is looked for: its path alone can name the wrong store.
    let reusedFacts = false;
    const openRetained: OpenProject = async (projectId, options) => {
      const project = await deps.scanner.getProject(projectId, {
        allowStaleSnapshot: true,
      });
      reusedFacts ||= project !== null;
      return project ?? openCurrent(projectId, options);
    };

    // These routes read a session; one that is saved keeps its project, and
    // so its history, when the folder or the link to it is gone.
    const saved = identity ? { savedSession: true } : undefined;
    if (identity) {
      // A stored identity names its own transcript, however old the project
      // facts beside it are.
      const workingProject = await openRetained(requestProjectId, saved);
      if (!workingProject) {
        return { error: "Project not found", status: 404 };
      }
      const transcriptProject =
        identity.projectId === requestProjectId
          ? workingProject
          : await openRetained(identity.projectId, saved);
      return transcriptProject
        ? {
            transcriptProject,
            transcriptProjectId: identity.projectId,
            identityLookup: { kind: "stored", identity },
            workingProject,
            workingProjectId: requestProjectId,
          }
        : { error: "Project not found", status: 404 };
    }

    const lookIn = async (open: OpenProject) => {
      const project = await open(requestProjectId);
      return {
        project,
        found:
          project &&
          (await findSessionFolder(
            {
              ...deps,
              scanner: {
                getOrCreateProject: (id, _provider, options) =>
                  open(id as UrlProjectId, options),
              },
            },
            sessionId,
            project,
            workingProjectId === requestProjectId,
          )),
      };
    };
    // Finding a transcript with older facts does not show that it is the only
    // one: a store another worktree has gained since is missing from them.
    let { project: workingProject, found } = await lookIn(
      (await hasWorktrees(requestProjectId)) ? openCurrent : openRetained,
    );
    // Only the project's facts say where such a session's transcript is, so
    // older ones are used only if they lead to it.
    if (
      workingProject &&
      reusedFacts &&
      !found &&
      !(await hasTranscript(workingProject, sessionId))
    )
      ({ project: workingProject, found } = await lookIn(openCurrent));
    if (!workingProject) {
      return { error: "Project not found", status: 404 };
    }
    if (found === AMBIGUOUS_TRANSCRIPT)
      return { error: "Session not found", status: 404 };
    const transcriptProject = found?.project ?? workingProject;
    const transcriptProjectId = found?.projectId ?? requestProjectId;

    return {
      transcriptProject,
      transcriptProjectId,
      identityLookup: { kind: "legacy" },
      workingProject,
      workingProjectId: requestProjectId,
    };
  };

  return {
    getGrokNativeProjectId,
    buildGrokNativeRedirectPath,
    buildSessionProjectRedirectPath,
    resolveSessionProjectRouting,
  };
}
