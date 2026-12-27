import {
  type ProviderName,
  type UrlProjectId,
  isUrlProjectId,
} from "@yep-anywhere/shared";
import type { Context, Hono } from "hono";
import type {
  SessionMetadata,
  SessionMetadataService,
} from "../metadata/index.js";
import { listedProjectId } from "../metadata/session-working-project.js";
import type { ProjectScanner } from "../projects/scanner.js";
import type { createSessionCreationRequests } from "./session-creation-requests.js";
import { inheritedWorkingProject } from "../sessions/session-launch-metadata.js";
import {
  inheritedSandboxSettings,
  sandboxWorkingProjectPath,
} from "../sessions/session-sandbox-inheritance.js";
import { CodexSessionReader } from "../sessions/codex-reader.js";
import { findSessionListSummaryAcrossProviders } from "../sessions/provider-resolution.js";
import type { Supervisor } from "../supervisor/Supervisor.js";
import { successorWorktreeOwner } from "../supervisor/session-launch-folder.js";
import { ForkSettingsPersistenceError } from "../supervisor/session-copy-types.js";
import type { Project } from "../supervisor/types.js";
import { RouterUnavailable } from "../services/AgentAuthRouter.js";
import {
  isClaudeSdkProviderName,
  isCodexProviderName,
  providerResolutionDeps,
  resolveSessionCloneProvider,
  type SessionProviderResolutionDeps,
} from "./session-provider-resolution.js";
import type { createSuccessorProjectGuard } from "./session-mutation-guards.js";
import { actingUsername } from "../auth/limitedLaunchPolicy.js";
import type { UserUsageService } from "../auth/UserUsageService.js";
import { resolveExistingSessionIdentity } from "./session-existing-identity.js";
import type {
  SessionIdentityLookup,
  SessionIdentity,
} from "../sessions/SessionIdentityStore.js";
import { openSessionWorkProject } from "./session-work-project.js";

/** What the clone route reads from the sessions route deps. */
export interface SessionCloneRouteDeps extends SessionProviderResolutionDeps {
  supervisor: Supervisor;
  scanner: ProjectScanner;
  sessionMetadataService?: SessionMetadataService;
  userUsageService?: UserUsageService;
  codexReaderFactory?: (projectPath: string) => CodexSessionReader;
}

/** The sessions route factory's closures the clone route calls. */
export interface SessionCloneRouteClosures {
  creationForRequest: ReturnType<
    typeof createSessionCreationRequests
  >["creationForRequest"];
  storedIdentityFor: (sessionId: string) => SessionIdentity | undefined;
  successorTarget: ReturnType<typeof createSuccessorProjectGuard>;
}

interface CloneRequestBody {
  title?: string;
  provider?: ProviderName;
  parentSessionId?: string;
  creationProvenance?: unknown;
}

async function readCloneBody(
  c: Context,
): Promise<CloneRequestBody | { error: string }> {
  let body: Omit<CloneRequestBody, "parentSessionId"> & {
    parentSessionId?: string | null;
  } = {};
  try {
    body = await c.req.json();
  } catch {
    // Body is optional
  }
  const parentSessionId = body.parentSessionId;
  if (
    parentSessionId !== undefined &&
    parentSessionId !== null &&
    typeof parentSessionId !== "string"
  ) {
    return { error: "parentSessionId must be a string or null" };
  }
  return {
    title: body.title,
    provider: body.provider,
    parentSessionId: parentSessionId?.trim() || undefined,
    creationProvenance: body.creationProvenance,
  };
}

type CloneSourceResolution = NonNullable<
  Awaited<ReturnType<typeof findSessionListSummaryAcrossProviders>>
>;

/** What the source session's saved state and native transcript say. */
interface CloneSource {
  metadata: SessionMetadata | undefined;
  resolution: CloneSourceResolution | null;
}

/** One operation-scoped identity snapshot owns every native source read. */
async function findCloneSource(
  deps: SessionCloneRouteDeps,
  {
    project,
    projectId,
    sessionId,
    identityLookup,
    preferredProvider,
  }: {
    project: Project;
    projectId: UrlProjectId;
    sessionId: string;
    identityLookup: SessionIdentityLookup;
    preferredProvider: ProviderName | undefined;
  },
): Promise<CloneSource> {
  const metadata = deps.sessionMetadataService?.getMetadata?.(sessionId);
  const sourceProject = await resolveExistingSessionIdentity({
    sessionId,
    requestProjectId: projectId,
    identityLookup,
    preferredProvider,
    metadata,
    folderOptional: true,
    scanner: deps.scanner,
    providerDeps: providerResolutionDeps(deps),
  });
  // Keep the explicit legacy provider-probe boundary when there is no YA row.
  const resolution = await findSessionListSummaryAcrossProviders(
    sourceProject?.transcriptProject ?? project,
    sessionId,
    sourceProject?.transcriptProjectId ?? projectId,
    providerResolutionDeps(deps),
    preferredProvider,
    identityLookup,
  );
  return { metadata, resolution };
}

/** Codex copies by forking a thread; Claude copies its transcript verbatim. */
function clonesThroughCodex(
  requested: ProviderName | undefined,
  resolution: CloneSourceResolution | null,
  project: Project,
): boolean {
  return (
    isCodexProviderName(requested) ||
    isCodexProviderName(resolution?.source.provider) ||
    isCodexProviderName(project.provider) ||
    (!resolution?.summary && project.provider === "claude")
  );
}

interface CloneContext extends CloneSource {
  project: Project;
  projectId: UrlProjectId;
  requestedProvider: ProviderName | undefined;
  /** The provider YA saved with the source session. */
  recordedProvider: ProviderName | undefined;
}

/** The copy fields that do not depend on how the copy is made. */
type CloneCopyOptions = Omit<
  Parameters<Supervisor["cloneSession"]>[0],
  "projectPath" | "providerName"
>;

interface ClonedSession {
  sessionId: string;
  entries: number;
  provider: ProviderName;
}

async function forkCodexThread(
  deps: SessionCloneRouteDeps,
  { project, projectId, metadata, resolution, requestedProvider }: CloneContext,
  options: CloneCopyOptions,
): Promise<ClonedSession> {
  const provider =
    resolution?.source.provider ??
    requestedProvider ??
    (isCodexProviderName(project.provider) ? project.provider : "codex");
  const projectPath = sandboxWorkingProjectPath(metadata, project.path);
  const fork = await deps.supervisor.forkSession({
    ...options,
    projectPath,
    worktreeOf: successorWorktreeOwner(metadata, projectId, projectPath),
    // A sandboxed source's clone stays listed with it.
    ...(metadata?.sandboxLevel === "project-write"
      ? { workingProjectId: inheritedWorkingProject(metadata, projectId) }
      : {}),
    providerName: provider,
  });
  return {
    sessionId: fork.sessionId,
    // Older /btw clients use this offset only until their prompt marker
    // arrives. A conservative bound hides inherited text without a scan.
    entries: Number.MAX_SAFE_INTEGER,
    provider,
  };
}

async function copyClaudeTranscript(
  deps: SessionCloneRouteDeps,
  {
    project,
    projectId,
    metadata,
    resolution,
    requestedProvider,
    recordedProvider,
  }: CloneContext,
  options: CloneCopyOptions,
): Promise<ClonedSession> {
  const provider = resolveSessionCloneProvider(
    resolution?.source.provider ?? project.provider,
    recordedProvider ?? requestedProvider,
    resolution?.summary?.provider,
  );
  const launchSettings = await deps.supervisor.resolveForkLaunchSettings(
    options.sessionId,
    project.path,
    provider,
  );
  const projectPath = sandboxWorkingProjectPath(metadata, project.path);
  const clone = await deps.supervisor.cloneSession({
    ...options,
    projectPath,
    worktreeOf: successorWorktreeOwner(metadata, projectId, projectPath),
    providerName: provider,
    launchSettings,
  });
  // The verbatim copy keeps every uuid, so the source's rewound groups
  // and any still-pending rewind mean the same rows in the clone
  // (topics/session-rewind.md).
  await deps.sessionMetadataService?.copyRewindState?.(
    options.sessionId,
    clone.sessionId,
  );
  return {
    sessionId: clone.sessionId,
    entries: clone.entries ?? Number.MAX_SAFE_INTEGER,
    provider,
  };
}

function cloneFailureResponse(
  c: Context,
  error: unknown,
  projectId: UrlProjectId,
) {
  const message =
    error instanceof Error ? error.message : "Failed to clone session";
  if (error instanceof ForkSettingsPersistenceError) {
    return c.json(
      { error: message, sessionId: error.sessionId, projectId },
      error.status as 409 | 500,
    );
  }
  return c.json(
    { error: message },
    error instanceof RouterUnavailable ? 409 : 500,
  );
}

/**
 * `POST .../sessions/:sessionId/clone`. Registered at the route's old position
 * in the sessions route factory, after the metadata routes, so route order is
 * unchanged.
 */
export function registerSessionCloneRoute(
  routes: Hono,
  deps: SessionCloneRouteDeps,
  closures: SessionCloneRouteClosures,
): void {
  const { creationForRequest, storedIdentityFor, successorTarget } = closures;

  const getCodexReader = (projectPath: string): CodexSessionReader | null =>
    deps.codexReaderFactory?.(projectPath) ??
    (deps.codexSessionsDir
      ? new CodexSessionReader({
          sessionsDir: deps.codexSessionsDir,
          projectPath,
        })
      : null);

  // POST /api/projects/:projectId/sessions/:sessionId/clone - Clone a session
  routes.post("/projects/:projectId/sessions/:sessionId/clone", async (c) => {
    const requestedProjectId = c.req.param("projectId");
    const sessionId = c.req.param("sessionId");

    // Validate projectId format at API boundary
    if (!isUrlProjectId(requestedProjectId)) {
      return c.json({ error: "Invalid project ID format" }, 400);
    }
    const target = await successorTarget(c, requestedProjectId, sessionId);
    if (target.refusal) return target.refusal;

    const work = await openSessionWorkProject(
      deps,
      sessionId,
      requestedProjectId,
    );
    if ("refusal" in work) {
      return c.json(work.refusal.body, work.refusal.status);
    }
    const { projectId, project } = work;

    if (
      !isClaudeSdkProviderName(project.provider) &&
      !isCodexProviderName(project.provider)
    ) {
      return c.json(
        { error: `Clone is not supported for ${project.provider} sessions` },
        400,
      );
    }

    const body = await readCloneBody(c);
    if ("error" in body) return c.json({ error: body.error }, 400);
    const { parentSessionId } = body;

    try {
      // A copy of a router-pinned session must be able to keep its account.
      deps.supervisor.assertRouterBindingInheritable(sessionId);
      const sourceIdentity = storedIdentityFor(sessionId);
      const sourceLookup: SessionIdentityLookup = sourceIdentity
        ? { kind: "stored", identity: sourceIdentity }
        : { kind: "legacy" };
      if (sourceIdentity && !sourceIdentity.native)
        return c.json(
          { error: "Session has no native transcript to clone" },
          409,
        );
      if (!project.sessionDir) {
        return c.json({ error: "Session directory not found" }, 500);
      }

      const { metadata, resolution } = await findCloneSource(deps, {
        project,
        projectId,
        sessionId,
        identityLookup: sourceLookup,
        preferredProvider: body.provider,
      });
      if (sourceIdentity && !resolution)
        return c.json({ error: "Session native transcript not found" }, 404);

      const throughCodex = clonesThroughCodex(
        body.provider,
        resolution,
        project,
      );
      if (throughCodex && !getCodexReader(project.path)) {
        return c.json({ error: "Codex session reader not available" }, 500);
      }
      const originalTitle = metadata?.customTitle ?? resolution?.summary?.title;
      const copy = await (throughCodex
        ? forkCodexThread
        : copyClaudeTranscript)(
        deps,
        {
          project,
          projectId,
          metadata,
          resolution,
          requestedProvider: body.provider,
          recordedProvider: sourceIdentity?.provider ?? metadata?.provider,
        },
        {
          sessionId,
          creation: creationForRequest(
            c,
            throughCodex ? undefined : body.creationProvenance,
            { asideOf: parentSessionId === sessionId ? sessionId : undefined },
          ),
          title:
            body.title ??
            (originalTitle ? `${originalTitle} [cloned]` : undefined),
          worktreeOwner: work.worktreeOwner,
          ...inheritedSandboxSettings(metadata),
        },
      );

      void deps.userUsageService?.recordSession(actingUsername(c));
      // /btw asides pass parentSessionId so the child can jump back into the
      // parent viewport. Creation recorded the clone's title, its source and
      // a link to that source; a link to another parent is recorded here.
      if (parentSessionId && parentSessionId !== sessionId) {
        await deps.sessionMetadataService?.updateMetadata(copy.sessionId, {
          parentSessionId,
          parentSessionKind: "btw-aside",
        });
      }

      return c.json({
        sessionId: copy.sessionId,
        messageCount: copy.entries,
        clonedFrom: sessionId,
        provider: copy.provider,
      });
    } catch (error) {
      const metadata = deps.sessionMetadataService?.getMetadata?.(sessionId);
      const worktreeOf = successorWorktreeOwner(
        metadata,
        projectId,
        sandboxWorkingProjectPath(metadata, project.path),
      );
      return cloneFailureResponse(
        c,
        error,
        listedProjectId(deps.sessionMetadataService, worktreeOf ?? projectId),
      );
    }
  });
}
